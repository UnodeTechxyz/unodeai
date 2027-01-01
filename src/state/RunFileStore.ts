import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { NO_HARD_LINKS, writeDurably } from '../history/durableFiles';
import { RUN_OWNER_LEASE_MS, RUN_SCHEMA_VERSIONS, RunLedger, type RunHostIdentity, type RunRecord } from '../observability/RunLedger';

const formatVersion = 1;
const historyLimit = 100;
const concurrentRecordReads = 8;
const initialGeneration = '0';
const writerPattern = '[0-9a-f-]{36}';
const revisionName = new RegExp('^([a-z0-9_~-]+)\\.(' + writerPattern + ')\\.([1-9][0-9]*)\\.json$');
const stageName = new RegExp('^stage\\.(' + writerPattern + ')\\.' + writerPattern + '\\.tmp$');
const departedName = new RegExp('^departed\\.(' + writerPattern + ')$');
const resetName = new RegExp('^reset\\.([0-9]{16}-' + writerPattern + ')\\.(pending|complete)$');

interface RunFile {
  name: string;
  pair: string;
  id: string;
  writerId: string;
  revision: number;
  generation: string;
  startedAt: string;
  status: RunRecord['status'];
}

export interface RunFileReset {
  generation: string;
  pending: boolean;
}

export interface RunFileStoreOptions {
  host?: RunHostIdentity;
  report?: (error: unknown) => void;
  /** True only when the host has evidence that the writer or epoch has ended. Unknown stays live for cleanup. */
  writerDeparted?: (writerId: string) => boolean;
  /** True only for an ended epoch with no open work. The key is the suffix of its heartbeat filename. */
  epochDeparted?: (epochFileKey: string) => boolean;
}

function fileKey(id: string): string {
  // Preserve ordinary IDs. Keep arbitrary legacy IDs distinct on case-insensitive filesystems.
  if (/^[a-z0-9_-]{1,128}$/.test(id) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(id)) return id;
  return '~' + createHash('sha256').update(id).digest('hex');
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isRunRecord(value: unknown): value is RunRecord {
  return isObject(value) && RUN_SCHEMA_VERSIONS.includes(value.schemaVersion as RunRecord['schemaVersion'])
    && typeof value.id === 'string' && value.id.length > 0 && typeof value.coordinatorId === 'string'
    && typeof value.startedAt === 'string'
    && (value.status === 'open' || value.status === 'closed')
    && ['activity', 'delegations', 'permissions', 'refusedDispatches', 'contextReceipts',
      'outcomeRepairs', 'verdicts', 'contentReceipts', 'reviewObservations', 'turnOutcomes', 'turns']
      .every(key => Array.isArray(value[key]) && value[key].every(isObject))
    && Array.isArray(value.correlationIds) && value.correlationIds.every(id => typeof id === 'string')
    && ['droppedActivityItems', 'droppedTurnOutcomes', 'droppedTurns'].every(key => Number.isSafeInteger(value[key]));
}

function newestFirst(left: Pick<RunRecord, 'id' | 'startedAt'>, right: typeof left): number {
  const leftTime = Date.parse(left.startedAt);
  const rightTime = Date.parse(right.startedAt);
  return (Number.isNaN(rightTime) ? -Infinity : rightTime) - (Number.isNaN(leftTime) ? -Infinity : leftTime)
    || (left.id < right.id ? -1 : Number(left.id > right.id));
}

function latestByWriter(files: readonly RunFile[]): RunFile[] {
  const latest = new Map<string, RunFile>();
  for (const file of files) {
    if (file.revision > (latest.get(file.writerId)?.revision ?? 0)) latest.set(file.writerId, file);
  }
  return [...latest.values()];
}

function resetFrom(names: readonly string[]): RunFileReset {
  let current = { generation: initialGeneration, pending: false };
  for (const name of names) {
    const match = resetName.exec(name);
    if (!match) continue;
    const [, generation, state] = match;
    if (generation > current.generation || (generation === current.generation && state === 'complete')) {
      current = { generation, pending: state === 'pending' };
    }
  }
  return current;
}

// An instance is bound to the generation in which it opens. Reopen after Reset with a fresh writer.
export class RunFileStore {
  readonly writerId = randomUUID();
  private revision = 0;
  private hardLinks = true;
  private tail: Promise<void> = Promise.resolve();
  private readonly inspected = new Map<string, RunFile | null>();
  private readonly delivered = new Map<string, number>();
  private readonly own = new Map<string, RunFile>();
  // A fold stays protected until a save submitted after delivery contains its facts.
  private readonly pendingFolds = new Map<string, number>(); // Infinity until delivered.
  private readSequence = 0;
  private cleanupNeeded = false;
  private checkRetention = false;
  private retired = false;
  private readonly departed = new Set<string>();

  private constructor(
    private readonly folder: string,
    readonly generation: string,
    private readonly options: RunFileStoreOptions,
  ) {}

  static async open(folder: string, options: RunFileStoreOptions = {}): Promise<RunFileStore> {
    await fs.mkdir(folder, { recursive: true });
    const entries = await fs.readdir(folder, { withFileTypes: true });
    const reset = resetFrom(entries.map(entry => entry.name));
    const store = new RunFileStore(folder, reset.generation, options);
    if (!reset.pending) await store.cleanup(entries.filter(entry => entry.isFile()).map(entry => entry.name));
    return store;
  }

  static async resetStatus(folder: string): Promise<RunFileReset> { return resetFrom(await fs.readdir(folder)); }

  resetStatus(): Promise<RunFileReset> { return RunFileStore.resetStatus(this.folder); }

  /** Seal a cleanly drained writer. This marker conveys no ownership-lease information. */
  retire(): Promise<void> {
    return this.ordered(async () => {
      if (this.retired) return;
      this.retired = true;
      if (this.revision && this.isCurrent(await this.resetStatus())) await this.publish('departed.' + this.writerId, '');
    });
  }

  beginReset(): Promise<string> {
    return this.ordered(async () => {
      const current = await this.resetStatus();
      if (current.pending) return current.generation;
      const counter = BigInt(current.generation.split('-')[0]) + 1n;
      const generation = String(counter).padStart(16, '0') + '-' + this.writerId;
      await this.publish('reset.' + generation + '.pending', '');
      return (await this.resetStatus()).generation;
    });
  }

  /** Complete after the caller has cleared the legacy sources. An interrupted Reset remains pending. */
  completeReset(generation: string): Promise<void> {
    return this.ordered(async () => {
      const current = await this.resetStatus();
      if (current.generation !== generation) throw new Error('Run history Reset was superseded');
      if (!current.pending) return;
      try {
        for (const [name, file] of this.inspected) if (file) this.inspected.delete(name);
        const { files, vanished, unreadable } = await this.rescanIfNeeded();
        if (unreadable || vanished.size) throw new Error('Could not read all run history for Reset');
        for (const file of files) {
          if (file.generation >= generation) continue;
          await this.unlink(file.name, true).catch(error => {
            // A concurrent Reset reader can briefly keep the file open on Windows.
            if ((error as NodeJS.ErrnoException)?.code === 'EPERM') return this.unlink(file.name, true);
            throw error;
          });
        }
        const latest = await this.resetStatus();
        if (latest.generation !== generation) throw new Error('Run history Reset was superseded');
        if (latest.pending) await this.publish('reset.' + generation + '.complete', '');
      } catch (error) {
        const latest = await this.resetStatus().catch(() => undefined);
        if (latest?.generation !== generation || latest.pending) throw error;
      }
    });
  }

  save(changed: readonly RunRecord[]): Promise<void> {
    if (!changed.length) return Promise.resolve();
    const deliveredThrough = this.readSequence;
    return this.ordered(async () => {
      let sweep = this.cleanupNeeded;
      try {
        const records = [...new Map(changed.map(run => [run.id, structuredClone(run)])).values()].sort(newestFirst);
        if (!records.every(isRunRecord)) throw new Error('Cannot save a malformed run record');
        await this.requireCurrent();
        for (const record of records) await this.replaceRun(record, deliveredThrough);
        const names = await this.requireCurrent();
        if (this.checkRetention) {
          const ids = new Set<string>();
          for (const name of names) {
            const match = revisionName.exec(name);
            if (match) ids.add(match[1]);
          }
          // The names only trigger a sweep. Pruning requires 100 validated, newer records.
          sweep ||= ids.size > historyLimit;
          this.checkRetention = false;
        }
      } catch (error) {
        this.report(error);
        throw error;
      }
      if (sweep) await this.cleanup();
    });
  }

  readChanged(): Promise<readonly RunRecord[]> {
    return this.ordered(async () => {
      if (this.retired || !this.isCurrent(await this.resetStatus())) return [];
      const loaded = new Map<string, RunRecord>();
      for (let attempt = 0; ; attempt++) {
        const { files, vanished, unreadable } = await this.scan(loaded);
        let incomplete = unreadable;
        const observed = new Set<string>();
        const rows: { file: RunFile; record: RunRecord }[] = [];
        for (const group of this.retainedGroups(files).slice(0, historyLimit)) {
          for (const file of latestByWriter(group)) {
            const own = file.writerId === this.writerId;
            if (own && (this.pendingFolds.get(file.id) !== Infinity || this.own.get(file.id)?.name !== file.name)) continue;
            observed.add(file.pair);
            if (file.revision <= (this.delivered.get(file.pair) ?? 0)) continue;
            const record = loaded.get(file.name) ?? await this.readRecord(file, vanished).catch(error => {
              incomplete = true;
              this.report(error);
            });
            if (record) rows.push({ file, record });
          }
        }
        if (vanished.size && attempt === 0) continue;
        // A cold open can leave old-generation files for this first validated scan.
        if (!incomplete && !vanished.size) await this.removeOldGenerations(files);
        if (!this.isCurrent(await this.resetStatus())) return [];
        for (const pair of this.delivered.keys()) {
          if (!incomplete && !observed.has(pair) && !vanished.has(pair)) this.delivered.delete(pair);
        }
        return rows;
      }
    }).then(rows => {
      // Advance at fulfillment, so a save enqueued during the read observes the older sequence.
      const deliveredAt = ++this.readSequence;
      for (const { file } of rows) {
        if (file.writerId === this.writerId) this.pendingFolds.set(file.id, deliveredAt);
        else this.delivered.set(file.pair, file.revision);
      }
      return rows.map(row => row.record);
    });
  }

  async touchHeartbeat(epoch: string, at = new Date()): Promise<void> {
    const handle = await fs.open(join(this.folder, 'heartbeat.' + fileKey(epoch)), 'a');
    try {
      await handle.utimes(at, at);
    } finally {
      await handle.close();
    }
  }

  /** An absent file returns undefined and an unreadable file returns null when no fallback was supplied. */
  async effectiveHeartbeat(epoch: string, recordedAtMs?: number): Promise<number | null | undefined> {
    try {
      const observed = await fs.stat(join(this.folder, 'heartbeat.' + fileKey(epoch)));
      return Math.max(observed.mtimeMs, Number.isFinite(recordedAtMs) ? recordedAtMs! : -Infinity);
    } catch (error) {
      if (isMissing(error)) return recordedAtMs;
      this.report(error);
      return recordedAtMs ?? null;
    }
  }

  private ordered<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work);
    this.tail = next.then(() => undefined, () => undefined);
    return next;
  }

  private isCurrent(reset: RunFileReset): boolean {
    return !reset.pending && reset.generation === this.generation;
  }

  private async requireCurrent(): Promise<string[]> {
    const names = await fs.readdir(this.folder);
    if (this.retired || !this.isCurrent(resetFrom(names))) throw new Error('Run history store must reopen after Reset or shutdown');
    return names;
  }

  private async replaceRun(record: RunRecord, deliveredThrough: number): Promise<void> {
    const previous = this.own.get(record.id);
    const foldedAt = this.pendingFolds.get(record.id);
    let saved = record;
    let foldRetired = false;
    if (previous && foldedAt !== undefined) {
      const vanished = new Set<string>();
      const pending = await this.readRecord(previous, vanished);
      if (pending) saved = this.merge([record, pending]);
      else {
        foldRetired = vanished.size > 0 && await this.outsideRetention(previous);
        if (!foldRetired) throw new Error('Could not read folded run history: ' + previous.name);
      }
    }
    await this.writeRun(saved);
    this.checkRetention ||= !previous || (previous.status === 'open' && saved.status === 'closed');
    if (foldRetired || (foldedAt !== undefined && foldedAt <= deliveredThrough && isDeepStrictEqual(saved, record))) {
      this.pendingFolds.delete(record.id);
    }
    // A different writer may already have pruned this predecessor while we were idle.
    if (previous && await this.unlink(previous.name) === 'absent') this.checkRetention = true;
  }

  private async outsideRetention(previous: RunFile): Promise<boolean> {
    if (previous.status !== 'closed') return false;
    const { files, vanished, unreadable } = await this.rescanIfNeeded();
    return !unreadable && !vanished.size && this.retainedGroups(files)
      .filter(([file]) => file.id !== previous.id && newestFirst(file, previous) < 0).length >= historyLimit;
  }

  private async writeRun(record: RunRecord): Promise<RunFile> {
    const revision = ++this.revision;
    const header = {
      version: formatVersion, runId: record.id, writerId: this.writerId,
      revision, generation: this.generation, startedAt: record.startedAt, status: record.status,
    };
    const pair = fileKey(record.id) + '.' + this.writerId;
    const name = pair + '.' + revision + '.json';
    await this.publish(name, JSON.stringify(header) + '\n' + JSON.stringify(record) + '\n');
    const file = { name, pair, id: record.id, writerId: this.writerId, revision, generation: this.generation,
      startedAt: record.startedAt, status: record.status };
    this.inspected.set(file.name, file);
    this.own.set(file.id, file);
    return file;
  }

  private async publish(name: string, content: string): Promise<void> {
    const stage = 'stage.' + this.writerId + '.' + randomUUID() + '.tmp';
    const staged = join(this.folder, stage);
    const final = join(this.folder, name);
    try {
      await writeDurably(staged, content);
      if (this.hardLinks) {
        try {
          await fs.link(staged, final);
          return;
        } catch (error) {
          if (!NO_HARD_LINKS.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
          this.hardLinks = false;
        }
      }
      // This writer owns the fresh name. Check for an existing file before the atomic rename fallback.
      try {
        await fs.lstat(final);
        throw new Error('Run history destination already exists: ' + name);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      await fs.rename(staged, final);
    } finally {
      await this.unlink(stage);
    }
  }

  private async scan(loaded?: Map<string, RunRecord>) {
    const names = (await fs.readdir(this.folder, { withFileTypes: true }))
      .filter(entry => entry.isFile()).map(entry => entry.name);
    const files: RunFile[] = [];
    const vanished = new Set<string>();
    const reports = new Map<string, unknown>();
    let unreadable = false;
    const revisionNames = names.filter(name => revisionName.test(name));
    const readRevision = async (name: string): Promise<RunFile | null | undefined> => {
      const match = revisionName.exec(name);
      if (!match) return;
      try {
        let file = this.inspected.get(name);
        if (file === undefined) {
          // Validate the body before counting this revision toward retention. Cache only metadata.
          const inspected = await this.inspect(name, match, error => reports.set(name, error));
          file = inspected?.file ?? null;
          this.inspected.set(name, file);
          if (inspected && file?.generation === this.generation && file.writerId !== this.writerId) {
            loaded?.set(name, inspected.record);
          }
        }
        return file;
      } catch (error) {
        if (isMissing(error)) vanished.add(match[1] + '.' + match[2]);
        else { unreadable = true; reports.set(name, error); }
      }
    };
    // Bound concurrent file reads, preserving enumeration order for records and diagnostics.
    for (let start = 0; start < revisionNames.length; start += concurrentRecordReads) {
      const namesInBatch = revisionNames.slice(start, start + concurrentRecordReads);
      const batch = await Promise.all(namesInBatch.map(readRevision));
      for (const name of namesInBatch) if (reports.has(name)) this.report(reports.get(name));
      for (const file of batch) if (file) files.push(file);
    }
    const listed = new Set(names);
    for (const name of this.inspected.keys()) {
      if (!listed.has(name)) this.inspected.delete(name);
    }
    return { names, files, vanished, unreadable };
  }

  private async rescanIfNeeded() {
    const scan = await this.scan();
    return scan.vanished.size ? this.scan() : scan;
  }

  private async readRecord(file: RunFile, vanished?: Set<string>): Promise<RunRecord | undefined> {
    try {
      const inspected = await this.inspect(file.name, revisionName.exec(file.name)!);
      return inspected?.file.generation === file.generation ? inspected.record : undefined;
    } catch (error) {
      this.inspected.delete(file.name);
      if (!vanished || !isMissing(error)) throw error;
      vanished.add(file.pair);
      return undefined;
    }
  }

  private async inspect(name: string, match: RegExpExecArray, report = (error: unknown) => this.report(error)):
      Promise<{ file: RunFile; record: RunRecord } | null> {
    const text = await fs.readFile(join(this.folder, name), 'utf8');
    const lineEnd = text.indexOf('\n');
    try {
      if (lineEnd < 0) throw new Error('No header line');
      const { version, runId: id, writerId, revision, generation, startedAt, status } = JSON.parse(text.slice(0, lineEnd));
      if (Number.isSafeInteger(version) && version !== formatVersion) {
        report(new Error('Unknown run history format: ' + name));
        return null;
      }
      const record: unknown = JSON.parse(text.slice(lineEnd + 1));
      if (!isRunRecord(record) || version !== formatVersion || id !== record.id
          || fileKey(id) !== match[1] || writerId !== match[2] || !Number.isSafeInteger(revision) || revision !== Number(match[3])
          || typeof generation !== 'string' || (generation !== initialGeneration && !resetName.test('reset.' + generation + '.pending'))
          || startedAt !== record.startedAt || status !== record.status) {
        throw new Error('Header and record do not match');
      }
      return { file: { name, pair: match[1] + '.' + writerId, id, writerId, revision, generation, startedAt, status }, record };
    } catch {
      report(new Error('Malformed run history: ' + name));
      return null;
    }
  }

  private retainedGroups(files: readonly RunFile[]): RunFile[][] {
    const groups = new Map<string, RunFile[]>();
    for (const file of files) {
      if (file.generation !== this.generation) continue;
      const group = groups.get(file.id);
      if (!group) groups.set(file.id, [file]);
      else if (newestFirst(file, group[0]) < 0) group.unshift(file);
      else group.push(file);
    }
    return [...groups.values()].sort((a, b) => newestFirst(a[0], b[0]));
  }

  private needsRecordCleanup(names: readonly string[]): boolean {
    const ids = new Set<string>();
    const retiredIds = new Set<string>();
    for (const name of names) {
      const match = revisionName.exec(name);
      if (!match) continue;
      const [, id, writer] = match;
      ids.add(id);
      if (this.canRemove(writer)) {
        if (retiredIds.has(id)) return true;
        retiredIds.add(id);
      }
    }
    return ids.size > historyLimit;
  }

  private async removeOldGenerations(files: readonly RunFile[]): Promise<void> {
    for (const file of files) {
      if (file.generation < this.generation) await this.unlink(file.name);
    }
  }

  private async cleanup(openingNames?: string[]): Promise<void> {
    this.cleanupNeeded = false;
    try {
      for (const name of openingNames ?? []) {
        const marker = departedName.exec(name);
        if (marker) this.departed.add(marker[1]);
      }
      const { names, files, vanished, unreadable } = openingNames && !this.needsRecordCleanup(openingNames)
        ? { names: openingNames, files: [], vanished: new Set<string>(), unreadable: false }
        : await this.rescanIfNeeded();
      if (unreadable || vanished.size) {
        this.cleanupNeeded = true;
        return;
      }
      await this.requireCurrent();
      for (const [index, group] of this.retainedGroups(files).entries()) {
        if (index >= historyLimit) await this.prune(group);
        else await this.fold(group.filter(file => this.canRemove(file.writerId)));
      }
      await this.removeOldGenerations(files);
      const stageCutoff = Date.now() - RUN_OWNER_LEASE_MS;
      const writers = new Set(names.flatMap(name => revisionName.exec(name)?.[2] ?? stageName.exec(name)?.[1] ?? []));
      for (const name of names) {
        const stage = stageName.exec(name);
        const reset = resetName.exec(name);
        if (stage && (this.canRemove(stage[1]) || await this.stageOlderThan(name, stageCutoff))) await this.unlink(name);
        if (reset && reset[1] < this.generation) await this.unlink(name);
        const marker = departedName.exec(name);
        if (marker && !writers.has(marker[1])) await this.unlink(name);
        if (name.startsWith('heartbeat.') && this.options.epochDeparted?.(name.slice('heartbeat.'.length))) {
          await this.unlink(name);
        }
      }
    } catch (error) {
      this.cleanupNeeded = true;
      this.report(error);
    }
  }

  private canRemove(writerId: string): boolean {
    return writerId === this.writerId || this.writerEnded(writerId);
  }

  private writerEnded(writerId: string): boolean {
    return this.departed.has(writerId) || this.options.writerDeparted?.(writerId) === true;
  }

  private async stageOlderThan(name: string, cutoff: number): Promise<boolean> {
    // Only the private name expires. If publication has not happened, it will fail and the caller retries.
    try {
      const stage = await fs.lstat(join(this.folder, name));
      return stage.isFile() && stage.mtimeMs < cutoff;
    } catch (error) {
      if (!isMissing(error)) throw error;
      return false;
    }
  }

  private async prune(files: readonly RunFile[]): Promise<void> {
    for (const latest of latestByWriter(files)) {
      if (latest.status !== 'closed' && !this.writerEnded(latest.writerId)) continue;
      let removed = true;
      for (const file of files) {
        if (file.writerId === latest.writerId && file !== latest && await this.unlink(file.name) === 'refused') removed = false;
      }
      // Keep the closed revision as proof that older open revisions may be retried.
      if (removed) await this.unlink(latest.name);
    }
  }

  private async fold(files: readonly RunFile[]): Promise<void> {
    if (files.length < 2) return;
    const latest = latestByWriter(files).sort((a, b) => Number(b.writerId === this.writerId) - Number(a.writerId === this.writerId)
      || (a.writerId < b.writerId ? -1 : Number(a.writerId > b.writerId)));
    const [first] = latest;
    let keep = first;
    if (latest.length > 1) {
      const records: RunRecord[] = [];
      for (const file of latest) {
        const record = await this.readRecord(file);
        if (!record) throw new Error('Could not read run history for folding: ' + file.name);
        records.push(record);
      }
      const merged = this.merge(records);
      const external = latest.filter(file => file.writerId !== this.writerId);
      const unread = external.some(file => file.revision > (this.delivered.get(file.pair) ?? 0));
      if (first.writerId !== this.writerId || !isDeepStrictEqual(records[0], merged)) keep = await this.writeRun(merged);
      this.pendingFolds.set(keep.id, Math.max(this.pendingFolds.get(keep.id) ?? 0, unread ? Infinity : this.readSequence));
      if (keep !== first && JSON.stringify(await this.readRecord(keep)) !== JSON.stringify(merged)) {
        throw new Error('Could not verify run history: ' + keep.name);
      }
      // If an unlink is refused, the covered source should not echo back alongside the fold.
      for (const file of external) this.delivered.set(file.pair, file.revision);
    }
    for (const file of files) {
      if (file.name !== keep.name) await this.unlink(file.name);
    }
  }

  private merge(records: readonly RunRecord[]): RunRecord {
    const ledger = new RunLedger([], { host: this.options.host });
    for (const record of records) ledger.mergePersistedRuns([record]);
    const merged = ledger.get(records[0].id);
    if (!merged) throw new Error('Could not merge run history: ' + records[0].id);
    if (Number.isNaN(Date.parse(merged.startedAt))) {
      const dated = records.find(record => !Number.isNaN(Date.parse(record.startedAt)));
      if (dated) merged.startedAt = dated.startedAt;
    }
    return merged;
  }

  private async unlink(name: string, required = false): Promise<'removed' | 'absent' | 'refused'> {
    let outcome: 'removed' | 'absent' = 'removed';
    try {
      await fs.unlink(join(this.folder, name));
    } catch (error) {
      if (!isMissing(error)) {
        if (required) throw error;
        this.cleanupNeeded = true;
        this.report(error);
        return 'refused';
      }
      outcome = 'absent';
    }
    const file = this.inspected.get(name);
    if (file && this.own.get(file.id)?.name === name) {
      this.own.delete(file.id);
      this.pendingFolds.delete(file.id);
    }
    this.inspected.delete(name);
    return outcome;
  }

  private report(error: unknown): void {
    try { this.options.report?.(error); } catch { /* Reporting must not change a save outcome. */ }
  }
}
