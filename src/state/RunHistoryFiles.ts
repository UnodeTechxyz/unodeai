import { basename } from 'node:path';
import type { RunLedger, RunRecord } from '../observability/RunLedger';
import { RunFileStore } from './RunFileStore';
import { RunHistorySaves } from './RunHistorySaves';
import { resetRunHistory, upgradeRunHistory, writeRunHistoryCutoverReceipt, type RunHistoryUpgradeOptions } from './RunHistoryUpgrade';

const resetPending = 'Run history is not being saved because Reset is pending. Restore access to the run history folder and retry Reset or reload.';
const unsaved = 'Run history could not be saved. Restore access to the run history folder. UnodeAi will retry on the next save.';

/** Owns the file store for an activation's bound workspace, including its Reset generation. */
export class RunHistoryFiles {
  private store?: RunFileStore;
  private saves?: RunHistorySaves;
  private ledger?: RunLedger;
  private generation?: string;
  private refreshing?: Promise<void>;
  private clearing = false;
  private closed = false;
  resetIsPending = false;
  private readonly notices = new Set<string>();

  constructor(private readonly options: RunHistoryUpgradeOptions, private readonly available: () => boolean,
    private readonly log: (error: unknown) => void, private readonly notice: (text: string) => void) {
    this.options = { ...options, storeOptions: { ...options.storeOptions, report: error => {
      this.log(error);
      const file = (error as NodeJS.ErrnoException)?.path;
      if (file?.endsWith('.json')) {
        this.warn('read', `Run history could not access ${basename(file)}. Restore access to that file in the run history folder.`);
      }
    } } };
  }

  async upgrade() {
    const result = await upgradeRunHistory(this.options);
    if (result.mode === 'files') this.bind(result.store);
    if (result.error) await this.report(result.error, result.mode === 'legacy'
      ? 'Earlier run history could not be copied. UnodeAi will retry on the next start.' : unsaved);
    return result;
  }

  async start(ledger: RunLedger, rows: readonly RunRecord[], restart: () => void): Promise<void> {
    this.ledger = ledger;
    this.saves = new RunHistorySaves(ledger, changed => this.save(changed), error => { void this.report(error); });
    await this.saves.restore(rows, async () => {
      if (!this.store) return;
      await this.heartbeats();
      restart();
    });
  }

  flush(): Promise<void> | undefined { return this.saves?.flush(); }

  refresh(retryFailed = true): Promise<void> {
    if (this.closed || this.clearing || !this.available() || !this.saves) return Promise.resolve();
    return this.refreshing ??= this.read(retryFailed).finally(() => { this.refreshing = undefined; });
  }

  async refreshForExport(): Promise<void> {
    await this.refresh(false).catch(this.log);
  }

  async touch(at: string): Promise<void> {
    const epoch = this.options.storeOptions?.host?.epoch;
    if (epoch && !this.closed && !this.clearing && this.available() && this.ledger?.hasLocallyOwnedWork()) {
      await this.store?.touchHeartbeat(epoch, new Date(at)).catch(this.log);
    }
  }

  async reset(): Promise<void> {
    this.clearing = true;
    this.notices.delete('reset');
    this.notices.delete('save');
    try {
      await this.refreshing?.catch(this.log);
      await resetRunHistory(this.options);
      this.saves?.discard();
      this.store = undefined;
      this.ledger?.clearRunHistory();
      this.bind(await RunFileStore.open(this.options.folder, this.options.storeOptions));
      this.resetIsPending = false;
      this.notices.delete('reset');
    } catch (error) {
      await this.report(error, undefined, true);
      throw error;
    } finally { this.clearing = false; }
  }

  async rememberResetCutover(): Promise<void> {
    if (this.store) await writeRunHistoryCutoverReceipt(this.options.bound, this.store.generation).catch(this.log);
  }

  async close(): Promise<void> {
    this.closed = true;
    try { await this.flush(); } finally { this.saves?.retire(); }
    await this.store?.retire();
  }

  private bind(store: RunFileStore | undefined): void {
    this.store = store;
    if (store) this.generation = store.generation;
  }

  private async read(retryFailed: boolean): Promise<void> {
    const observed = await this.store?.resetStatus().catch(error => {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (!observed) this.store = undefined;
    const store = this.store ?? await RunFileStore.open(this.options.folder, this.options.storeOptions);
    const status = observed ?? await store.resetStatus();
    const reopening = !this.store || status.generation < store.generation;
    if (this.generation !== undefined && status.generation > this.generation) {
      this.saves?.discard();
      this.ledger?.clearRunHistory();
    }
    this.generation = status.generation;
    this.resetIsPending = status.pending;
    if (status.pending) {
      this.store = undefined;
      this.warn('reset', resetPending);
      return;
    }
    const current = status.generation === store.generation ? store : await RunFileStore.open(this.options.folder, this.options.storeOptions);
    if (current.generation !== status.generation) return;
    const rows = await current.readChanged();
    const latest = await current.resetStatus();
    if (latest.pending || latest.generation !== current.generation) return;
    if (this.clearing || this.closed || !this.available()) return;
    this.bind(current);
    this.saves?.merge(rows);
    await this.heartbeats();
    if (reopening) await this.saves?.flush(retryFailed).catch(() => undefined);
    else if (retryFailed) await this.saves?.retryFailed()?.catch(() => undefined);
  }

  private async heartbeats(): Promise<void> {
    const store = this.store;
    if (!store || !this.ledger) return;
    const epochs = this.ledger.openOwnerEpochs();
    const sampled = await Promise.all([...epochs].map(async epoch =>
      [epoch, await store.effectiveHeartbeat(epoch)] as const));
    if (store === this.store) this.ledger.observeFileHeartbeats(new Map(sampled));
  }

  private async save(rows: readonly RunRecord[]): Promise<void> {
    if (!this.available()) throw new Error('Run history workspace changed');
    if (this.clearing || !this.store) throw new Error('Run history folder unavailable');
    await this.store.save(rows);
  }

  private warn(kind: string, text: string): void {
    if (this.closed || this.notices.has(kind)) return;
    this.notices.add(kind);
    this.notice(text);
  }

  private async report(error: unknown, message = unsaved, explicitReset = false): Promise<void> {
    this.log(error);
    const status = await RunFileStore.resetStatus(this.options.folder).catch(() => undefined);
    if (status) this.resetIsPending = status.pending;
    if (this.resetIsPending) this.warn('reset', resetPending);
    else if (!explicitReset) this.warn('save', message);
  }
}
