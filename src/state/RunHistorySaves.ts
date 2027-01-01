import { isDeepStrictEqual } from 'node:util';
import { DirtyRunIds } from '../observability/DirtyRunIds';
import type { RunLedger, RunRecord } from '../observability/RunLedger';
import { PersistenceLane } from './PersistenceLane';

/** A window's ordered saves. Disk snapshots are captured only when their write starts. */
export class RunHistorySaves {
  private dirty = new DirtyRunIds();
  private readonly lane: PersistenceLane<boolean>;
  private imported?: Map<string, RunRecord[]>;
  private starting = true;
  private retired = false;
  private retryPending = false;

  constructor(private readonly ledger: RunLedger,
    private readonly save: (rows: readonly RunRecord[]) => Promise<void>, report: (error: unknown) => void) {
    this.lane = new PersistenceLane(retry => this.write(retry), report);
    // Register before other listeners. A later listener is allowed to throw.
    ledger.onDidChange((progressOnly, ids) => {
      if (this.retired || !ids.size) return;
      const changed = this.imported ? new Set([...ids].filter(id => {
        const current = ledger.get(id);
        const copies = this.imported?.get(id);
        if (!current) return false;
        if (!copies || copies.some(copy => isDeepStrictEqual(copy, current))) return !copies;
        const stored: unknown = JSON.parse(JSON.stringify(current));
        return !copies.some(copy => isDeepStrictEqual(copy, stored));
      })) : ids;
      if (!changed.size) return;
      this.dirty.add(changed);
      if (this.starting) return;
      if (progressOnly) this.lane.ordinary(() => false);
      else void this.flush().catch(() => undefined);
    }, { includePersistedMerges: true });
  }

  merge(rows: readonly RunRecord[]): void {
    if (!rows.length || this.retired) return;
    const imported = new Map<string, RunRecord[]>();
    for (const row of rows) {
      const copies = imported.get(row.id);
      if (copies) copies.push(row);
      else imported.set(row.id, [row]);
    }
    this.imported = imported;
    try { this.ledger.mergePersistedRuns(rows); } finally { this.imported = undefined; }
  }

  /** The first read and restart repair share one save attempt before starting rework. */
  async restore(rows: readonly RunRecord[], restart: () => void | Promise<void>): Promise<void> {
    this.merge(rows);
    this.dirty.add(this.ledger.takeInitialChanges());
    const restarting = restart();
    if (restarting) await restarting;
    this.starting = false;
    // The lane reports the failure and the write retains failed IDs for the next save.
    await this.flush().catch(() => undefined);
  }

  flush(separately = false): Promise<void> { return this.lane.barrier(separately); }

  retryFailed(): Promise<void> | undefined {
    // A normal queued write already includes the failed IDs. Leave it to its existing pacing.
    if (this.retryPending && this.lane.isIdle()) return this.lane.barrier(true);
  }

  /** Used on a generation change before admitting work for the new store. */
  discard(): void {
    this.lane.cancel();
    this.dirty = new DirtyRunIds();
    this.retryPending = false;
  }

  retire(): void {
    this.retired = true;
    this.discard();
  }

  private async write(retry: boolean): Promise<void> {
    if (this.retired) return;
    this.retryPending = false;
    const tracker = this.dirty;
    const dirty = tracker.take();
    const rows = [...dirty.ids].flatMap(id => this.ledger.get(id) ?? []);
    if (!rows.length) return dirty.confirm();
    if (retry) {
      try { await this.writeSeparately(rows, tracker); } finally { dirty.confirm(); }
      return;
    }
    try {
      await this.save(rows);
      dirty.confirm();
    } catch (error) {
      if (tracker !== this.dirty) return;
      if (rows.length === 1) {
        dirty.retry();
        this.retryPending = true;
        throw error;
      }
      // One unreadable request can stop a batch. Isolate it while preserving the order of writes.
      try { await this.writeSeparately(rows, tracker); } catch { throw error; }
      finally { dirty.confirm(); }
    }
  }

  private async writeSeparately(rows: readonly RunRecord[], tracker: DirtyRunIds): Promise<void> {
    const failed = new Set<string>();
    let firstError: unknown;
    for (const row of rows) {
      if (tracker !== this.dirty) return;
      try { await this.save([row]); } catch (error) {
        if (!failed.size) firstError = error;
        failed.add(row.id);
      }
    }
    if (failed.size && tracker === this.dirty) {
      tracker.add(failed);
      this.retryPending = true;
      throw firstError;
    }
  }
}
