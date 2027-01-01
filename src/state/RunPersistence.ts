import type { Memento } from 'vscode';
import { RunLedger, type RunHostIdentity, type RunLedgerOptions, type RunRecord } from '../observability/RunLedger';
import { PersistenceLane } from './PersistenceLane';

const RUNS_KEY = 'roam.runs';
const RUNS_MERGED_KEY = 'roam.runs.merged.v8';
const RUNS_HOST_PREFIX = 'roam.runs.host.';

interface RunSource {
  key: string;
  snapshot: unknown;
}

interface AppliedRunSource {
  snapshot: unknown;
  deadline: number;
}

export class RunPersistence {
  private runSources?: { ledger: RunLedger; applied: Map<string, AppliedRunSource> };
  private ownRunSnapshot?: RunRecord[];
  private runWriteUncertain = false;
  private runBaselineWriteUncertain = false;
  private readonly runLane = new PersistenceLane<RunRecord[]>(
    async runs => {
      this.runWriteUncertain = true;
      await this.workspaceState.update(this.runWriterId ? RUNS_HOST_PREFIX + this.runWriterId : RUNS_KEY, runs);
      this.ownRunSnapshot = runs;
      this.runWriteUncertain = false;
    },
    error => this.persistenceDegraded(error));

  constructor(
    private readonly workspaceState: Memento,
    private readonly runWriterId: string | undefined,
    private readonly runHost: RunHostIdentity | undefined,
    private readonly runOwnerLeaseMs: number,
    private readonly replacementRunStorage: boolean,
    private readonly hasWorkspace: () => boolean,
    private readonly isRetired: () => boolean,
    private readonly persistenceDegraded: (error: unknown) => void,
  ) {}

  /** Capture the current ledger when its cumulative write can start. */
  recordRunChange(progressOnly: boolean | undefined, capture: () => RunRecord[]): Promise<void> | undefined {
    if (!this.hasWorkspace() || this.isRetired()) return;
    if (progressOnly === true) this.runLane.ordinary(capture);
    else return this.runLane.barrierCapture(capture);
  }
  close(): Promise<void> { return this.runLane.close(); }
  flush(): Promise<void> { return this.runLane.flush(); }
  clearAppliedSources(): void {
    this.runSources = undefined;
    this.ownRunSnapshot = undefined;
    this.runWriteUncertain = false;
    this.runBaselineWriteUncertain = false;
  }

  /**
   * Deliberately unvalidated storage. `RunLedger` normalizes these values before any consumer can
   * receive a RunRecord; a named shape here would promise that validation already happened.
   */
  async loadRuns(observedAt = new Date().toISOString()): Promise<unknown[]> {
    return this.loadRunHistory(observedAt);
  }

  async restoreRunLedger(observedAt: string, options: RunLedgerOptions, startStage?: (stage: string) => () => void): Promise<RunLedger> {
    const applied = new Map<string, AppliedRunSource>();
    const records = await this.loadRunHistory(observedAt, applied, startStage);
    const finishConstruction = startStage?.('second-ledger');
    const ledger = new RunLedger(records, options);
    this.runSources = { ledger, applied };
    finishConstruction?.();
    return ledger;
  }

  private async loadRunHistory(observedAt: string, applied?: Map<string, AppliedRunSource>,
    startStage?: (stage: string) => () => void): Promise<RunRecord[]> {
    if (!this.hasWorkspace() || this.isRetired()) return [];
    const finishRead = startStage?.('ledger-read');
    const hostShards = this.readRunShards();
    const currentShardKey = this.currentRunShardKey();
    // Read this host's shard first. Together with the host-aware merge, that makes this process's
    // live row authoritative even when a stalled observer wrote a terminal copy elsewhere.
    hostShards.sort((left, right) => Number(right.key === currentShardKey) - Number(left.key === currentShardKey));
    const sharedSources = this.readSharedRunSources();
    const sources = [...hostShards, ...sharedSources];
    finishRead?.();
    const finishMerge = startStage?.('ledger-merge');
    const merged = this.mergeDurableRuns(sources);
    finishMerge?.();
    const finishWrite = startStage?.('ledger-write');
    let writtenBaseline: unknown;
    try {
      writtenBaseline = await this.consolidateRunShards(merged, sharedSources[0].snapshot, hostShards,
        currentShardKey, Date.parse(observedAt));
    } finally { finishWrite?.(); }
    if (applied && this.replacementRunStorage) {
      for (const source of sources) {
        if (source.key !== currentShardKey) applied.set(source.key, this.appliedRunSource(source));
      }
      if (writtenBaseline) applied.set(RUNS_MERGED_KEY, { snapshot: writtenBaseline, deadline: Infinity });
    }
    return merged;
  }

  async refreshRunLedger(ledger: RunLedger, observedAt: string): Promise<void> {
    if (!this.hasWorkspace() || this.isRetired()) {
      this.runSources = undefined;
      return;
    }
    const currentShardKey = this.currentRunShardKey();
    if (!currentShardKey) {
      ledger.mergePersistedRuns(await this.loadRuns(observedAt));
      return;
    }

    // A fresh host UUID has a single writer. Its stored shard is an older copy of this live ledger.
    const foreignShards = this.readRunShards(currentShardKey);
    const sharedSources = this.readSharedRunSources();
    const previous = this.runSources?.ledger === ledger ? this.runSources.applied : undefined;
    const applied = new Map<string, AppliedRunSource>();
    let changed = false;
    let deadline = Infinity;
    for (const source of [...foreignShards, ...sharedSources]) {
      const last = previous?.get(source.key);
      const hit = this.replacementRunStorage && last && last.snapshot === source.snapshot;
      if (!hit) {
        if (Array.isArray(source.snapshot)) ledger.mergePersistedRuns(source.snapshot);
        changed = true;
      }
      const entry = hit ? last : this.appliedRunSource(source);
      applied.set(source.key, entry);
      deadline = Math.min(deadline, entry.deadline);
    }
    this.runSources = { ledger, applied };

    const observedAtMs = Date.parse(observedAt);
    const now = Number.isFinite(observedAtMs) ? observedAtMs : Date.now();
    if (now < deadline && !(foreignShards.length === 0 && (changed || this.runBaselineWriteUncertain))) return;
    // The heartbeat starts a write before refresh. Use the lane's detached, acknowledged value for
    // the durable view. A failed write may already have changed the memento and cannot prove deletion.
    await this.runLane.flush();
    if (this.runWriteUncertain || this.isRetired()) return;
    const durableShards = this.readRunShards(currentShardKey);
    const durableShared = this.readSharedRunSources();
    if (durableShards.length > 0
        && !durableShards.some(({ snapshot }) => runShardLeaseExpired(snapshot, now, this.runOwnerLeaseMs))) return;
    const own = this.ownRunSnapshot ? [{ key: currentShardKey, snapshot: this.ownRunSnapshot }] : [];
    const snapshots = [...own, ...durableShards, ...durableShared].flatMap(({ snapshot }) =>
      Array.isArray(snapshot) ? [snapshot] : []);
    const merged = ledger.snapshotForRunConsolidation(snapshots, { host: this.runHost, ownerLeaseMs: this.runOwnerLeaseMs });
    await this.consolidateRunShards(merged, durableShared[0].snapshot, durableShards, currentShardKey, now);
  }

  private currentRunShardKey(): string | undefined {
    return this.runWriterId ? RUNS_HOST_PREFIX + this.runWriterId : undefined;
  }

  private readRunShards(exclude?: string): RunSource[] {
    return this.workspaceState.keys()
      .filter(key => key.startsWith(RUNS_HOST_PREFIX) && key !== exclude)
      .map(key => ({ key, snapshot: this.workspaceState.get<unknown>(key) }));
  }

  private readSharedRunSources(): [RunSource, RunSource] {
    // v0.9.79 and older read the legacy key. Leave it available as a read-only migration input.
    return [
      { key: RUNS_MERGED_KEY, snapshot: this.workspaceState.get<unknown>(RUNS_MERGED_KEY) },
      { key: RUNS_KEY, snapshot: this.workspaceState.get<unknown>(RUNS_KEY) },
    ];
  }

  private appliedRunSource(source: RunSource): AppliedRunSource {
    let deadline = Infinity;
    if (source.key.startsWith(RUNS_HOST_PREFIX) && Array.isArray(source.snapshot)) {
      const heartbeat = newestRunShardHeartbeatMs(source.snapshot);
      deadline = heartbeat === undefined ? -Infinity : heartbeat + this.runOwnerLeaseMs;
    }
    return { snapshot: source.snapshot, deadline };
  }

  private mergeDurableRuns(sources: readonly RunSource[]): RunRecord[] {
    const ledger = new RunLedger([], { host: this.runHost, ownerLeaseMs: this.runOwnerLeaseMs });
    for (const { snapshot } of sources) {
      if (Array.isArray(snapshot)) ledger.mergePersistedRuns(snapshot);
    }
    return ledger.snapshot();
  }

  async saveRuns(runs: RunRecord[]): Promise<void> {
    if (!this.hasWorkspace() || this.isRetired()) return;
    // A host-specific key prevents concurrent editor windows from racing one whole-array value. loadRuns()
    // merges every shard by run/delegation identity, so a second window cannot erase the first window's row.
    return this.runLane.barrier(runs);
  }

  private async consolidateRunShards(
    merged: RunRecord[],
    mergedBaseline: unknown,
    hostShards: readonly RunSource[],
    currentShardKey: string | undefined,
    observedAtMs: number,
  ): Promise<unknown> {
    const workspaceState = this.workspaceState;
    let writtenBaseline: unknown;
    // Avoid serializing and rewriting the retained ledger on every five-second active maintenance tick.
    // An identical baseline is already the durable prerequisite for the shard deletions below.
    if (this.runBaselineWriteUncertain || !sameStoredSnapshot(mergedBaseline === undefined ? [] : mergedBaseline, merged)) {
      // Memento replaces its in-memory value before the write is acknowledged. Equality following
      // a failed write cannot establish that the baseline reached storage.
      this.runBaselineWriteUncertain = true;
      const write = workspaceState.update(RUNS_MERGED_KEY, merged);
      // VS Code replaces the value synchronously. Capture it before any storage notification can
      // supply a different baseline. Other mementos may miss this token on the next read.
      if (this.replacementRunStorage) writtenBaseline = workspaceState.get<unknown>(RUNS_MERGED_KEY);
      await write;
      this.runBaselineWriteUncertain = false;
    }
    if (!currentShardKey) return writtenBaseline;

    const safeObservedAtMs = Number.isFinite(observedAtMs) ? observedAtMs : Date.now();
    for (const shard of hostShards) {
      if (this.isRetired()) break;
      const isCurrentShard = shard.key === currentShardKey;
      if ((isCurrentShard && runShardHasOwnerHeartbeat(shard.snapshot))
          || !runShardLeaseExpired(shard.snapshot, safeObservedAtMs, this.runOwnerLeaseMs)) {
        continue;
      }
      // The baseline is now byte-identical to the merged view (either pre-existing or just written).
      // Re-read before deletion so a resumed foreign host cannot lose a heartbeat or terminal event.
      const latest = workspaceState.get<unknown>(shard.key, []);
      if (!sameStoredSnapshot(latest, shard.snapshot)
          || (isCurrentShard && runShardHasOwnerHeartbeat(latest))
          || !runShardLeaseExpired(latest, safeObservedAtMs, this.runOwnerLeaseMs)) {
        continue;
      }
      await workspaceState.update(shard.key, undefined);
    }
    return writtenBaseline;
  }
}

function runShardLeaseExpired(snapshot: unknown, observedAtMs: number, ownerLeaseMs: number): boolean {
  if (!Array.isArray(snapshot)) return false;
  if (snapshot.length === 0) return true;
  const newestHeartbeatMs = newestRunShardHeartbeatMs(snapshot);
  // A valid array with no owner heartbeat is a pre-v0.9.80 migration shard. Once its exact bytes
  // are in the baseline it has no live lease to protect and can be collected immediately.
  return newestHeartbeatMs === undefined || observedAtMs - newestHeartbeatMs >= ownerLeaseMs;
}

function runShardHasOwnerHeartbeat(snapshot: unknown): boolean {
  return Array.isArray(snapshot) && newestRunShardHeartbeatMs(snapshot) !== undefined;
}

function newestRunShardHeartbeatMs(snapshot: unknown[]): number | undefined {
  let newestHeartbeatMs: number | undefined;
  for (const run of snapshot) {
    if (!run || typeof run !== 'object' || !Array.isArray((run as { delegations?: unknown }).delegations)) continue;
    for (const delegation of (run as { delegations: unknown[] }).delegations) {
      if (!delegation || typeof delegation !== 'object') continue;
      const owner = (delegation as { owner?: unknown }).owner;
      if (!owner || typeof owner !== 'object') continue;
      const heartbeatAt = (owner as { heartbeatAt?: unknown }).heartbeatAt;
      if (typeof heartbeatAt !== 'string') continue;
      const heartbeatMs = Date.parse(heartbeatAt);
      if (!Number.isFinite(heartbeatMs)) continue;
      newestHeartbeatMs = newestHeartbeatMs === undefined
        ? heartbeatMs
        : Math.max(newestHeartbeatMs, heartbeatMs);
    }
  }
  return newestHeartbeatMs;
}

function sameStoredSnapshot(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    // workspaceState should contain serializable values. If it does not, retain the shard rather than
    // deleting something whose post-merge identity cannot be proved.
    return false;
  }
}
