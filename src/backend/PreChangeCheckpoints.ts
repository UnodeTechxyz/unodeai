/*---------------------------------------------------------------------------------------------
 *  UnodeAi - PreChangeCheckpoints
 *  The restore point a host change takes before it replaces or removes an existing file: the file's exact bytes, kept
 *  in this workspace's RawCheckpointStore and complete on disk (payload and index) before the change acts. When they
 *  cannot be kept (there is no room without dropping a restore point still in use, the store cannot be used or
 *  written), the capture says why. v0.9.99: the caller then still makes the change and says it has no restore point;
 *  a file too large to read whole is copied on disk instead of from memory.
 *
 *  Pins. Each restore point is pinned from its capture until its change has settled. The first restore point a request
 *  keeps of a file stays pinned until that request ends, so what the file held before the request touched it cannot
 *  be dropped for room while the request still works on it. A request's end is seen at the next capture; until then
 *  its pins hold, which can only refuse a capture, never drop a restore point.
 *
 *  One store per workspace: its directory is named by the workspace's identity, and a store never removes anything
 *  outside its own directory, so room is made only from this workspace's own restore points.
 *--------------------------------------------------------------------------------------------*/

import { createHash, randomUUID } from 'crypto';
import * as path from 'path';
import { workspaceRootIdentity, type WorkspaceRootBinding } from '../state/WorkspaceRootIdentity';
import type { HistoryFileState } from '../history/HistoryRecords';
import type { RecoveryObserver } from '../history/RecoveryManifest';
import type { CheckpointRawRef } from './Checkpoints';
import {
  RAW_CHECKPOINT_LIMITS,
  type RawCheckpointPin,
  type RawCheckpointRefusalCode,
  type RawCheckpointStore,
  type RawFileState,
} from './RawCheckpointStore';

/** One change about to replace or remove an existing file. */
export interface PreChangeCheckpointRequest {
  agentId: string;
  /** The request the change belongs to. Its first restore point of each file stays pinned until it ends. */
  requestId?: string;
  /** As the tool reported it, for display. */
  path: string;
  /** The absolute file, as the tool resolved it. */
  target: string;
  /** Where it leads on disk: one restore point per request is pinned per physical file. */
  physical: string;
  /**
   * The bytes the change replaces: what the plan read, and what the last look before this capture still found.
   * Undefined when the file was too large to read whole.
   */
  bytes: Buffer | undefined;
  /**
   * v0.9.99: the size and SHA-256 the plan observed. Without `bytes`, the restore point is copied from `physical` on
   * disk, and kept only when the copy has exactly this size and SHA-256.
   */
  expected?: { size: number; sha256: string };
}

/** How the change ended: what it left (read back), not made (the file proven unchanged), or not confirmed. */
export type PreChangeSettlement =
  | { kind: 'committed'; after: RawFileState }
  | { kind: 'not-committed' }
  | { kind: 'uncertain' };

export interface PreChangeCheckpoint {
  readonly id: string;
  /**
   * Settle the restore point once its change ended. A change that was made, or may have been, keeps it and returns
   * the reference its record carries; one that was not made removes it. Only the first call acts.
   */
  settle(result: PreChangeSettlement): Promise<CheckpointRawRef | undefined>;
}

export type PreChangeCheckpointOutcome =
  | { status: 'kept'; checkpoint: PreChangeCheckpoint }
  /**
   * No restore point was kept; the change still goes ahead. v0.9.110: `observe` records, for the request's restore
   * manifest, that the file changed without one and how the change ended; settle it like a kept one.
   */
  | { status: 'refused'; code: RawCheckpointRefusalCode; reason: string; observe?: PreChangeCheckpoint };

export interface PreChangeCheckpointsOptions {
  /** Open this workspace's store. Called once, at the first need. */
  open: () => Promise<RawCheckpointStore>;
  /** Whether a request still runs. When this cannot be told, the request is taken as running. */
  isRequestRunning: (requestId: string) => boolean;
  platform?: NodeJS.Platform;
  /**
   * v0.9.110 R1: told of every restore point a request's change takes (or could not take) and of how the change
   * ended, so the request's restore manifest names each file it changed. Never told file content.
   */
  recovery?: RecoveryObserver;
}

/** This workspace's own directory for raw-byte restore points, and the identity its index records. */
export function rawCheckpointLocation(storageRoot: string, workspaceRoot: string, binding?: WorkspaceRootBinding): { directory: string; workspaceId: string } {
  const workspaceId = workspaceRootIdentity(workspaceRoot, binding);
  return { directory: path.join(storageRoot, 'checkpoints', 'raw-v1', workspaceId), workspaceId };
}

/** The previous root key is a read-only import source, never a POSIX cleanup target. */
export function legacyRawCheckpointLocation(storageRoot: string, binding: WorkspaceRootBinding | undefined):
  { directory: string; workspaceId: string } | undefined {
  const workspaceId = binding?.legacyId;
  return workspaceId ? { directory: path.join(storageRoot, 'checkpoints', 'raw-v1', workspaceId), workspaceId } : undefined;
}

export class PreChangeCheckpoints {
  private opened?: Promise<{ store: RawCheckpointStore } | { unavailable: string }>;
  /** Per request, the first restore point it kept of each file, by physical key. */
  private readonly requestPins = new Map<string, Map<string, RawCheckpointPin>>();
  /** v0.9.110 H1: per request, captures whose hold the recovery observer is still taking over. */
  private readonly handoffs = new Map<string, number>();
  private readonly platform: NodeJS.Platform;

  constructor(private readonly options: PreChangeCheckpointsOptions) {
    this.platform = options.platform ?? process.platform;
  }

  /** The workspace's store, opened (and its crash leftovers reconciled) once; or why there is none. */
  store(): Promise<{ store: RawCheckpointStore } | { unavailable: string }> {
    this.opened ??= this.options.open().then((store) => ({ store }), (error: unknown) => ({
      unavailable: `the restore-point store could not be opened (${errorText(error)}).`,
    }));
    return this.opened;
  }

  /** Keep the bytes a change is about to replace or remove. A refusal kept nothing; the caller says so. */
  async capture(request: PreChangeCheckpointRequest): Promise<PreChangeCheckpointOutcome> {
    this.releaseEndedRequests();
    if (!request.bytes && !request.expected) {
      const reason = `the file is larger than ${Math.round(RAW_CHECKPOINT_LIMITS.maxPayloadBytes / (1024 * 1024))} MiB and its content was not read.`;
      return { status: 'refused', code: 'too-large', reason, ...this.observeUnkept(request, reason) };
    }
    const opened = await this.store();
    if ('unavailable' in opened) {
      return { status: 'refused', code: 'unavailable', reason: opened.unavailable, ...this.observeUnkept(request, opened.unavailable) };
    }
    const { store } = opened;
    const captured = await store.capture({
      agentId: request.agentId,
      ...(request.requestId ? { requestId: request.requestId } : {}),
      path: request.path,
      target: request.target,
      bytes: request.bytes ?? { copyFrom: request.physical, size: request.expected!.size, sha256: request.expected!.sha256 },
    });
    if (captured.status === 'refused') {
      // The change still goes ahead; the manifest says this file has no restore point.
      return { status: 'refused', code: captured.code, reason: captured.reason, ...this.observeUnkept(request, captured.reason) };
    }
    const held = this.holdForRequest(store, request, captured.entry.id);
    const writePin = captured.pin;
    const before = captured.entry.before;
    if (request.requestId) {
      this.observe(() => this.handOff(request.requestId!, this.options.recovery?.captured({
        rootRequestId: request.requestId!, agentId: request.agentId, targetId: captured.entry.id,
        displayPath: request.path, physicalTarget: request.physical,
        before: before.exists ? { kind: 'file', sha256: before.sha256, size: before.size, payloadRef: captured.entry.id } : { kind: 'absent' },
        coverage: 'exact',
      })));
    }
    const tell = (outcome: 'committed' | 'not-committed' | 'uncertain', after?: RawFileState) => {
      if (request.requestId) this.observe(() => this.options.recovery?.settled({ rootRequestId: request.requestId!, targetId: captured.entry.id,
        outcome, ...(after ? { after: fileState(after) } : {}) }));
    };
    let settled = false;
    return {
      status: 'kept',
      checkpoint: {
        id: captured.entry.id,
        settle: async (result) => {
          if (settled) return undefined;
          settled = true;
          if (result.kind === 'not-committed') {
            // Nothing was replaced: there is nothing to restore, and the request's first restore point is still to come.
            held?.release();
            writePin.release();
            await store.remove(captured.entry.id).catch(() => false);
            tell('not-committed');
            return undefined;
          }
          if (result.kind === 'uncertain') {
            writePin.release();
            tell('uncertain');
            return { id: captured.entry.id };
          }
          // Recorded while still pinned, so nothing drops the entry before it knows what the change left.
          if (request.requestId) this.observe(() => this.options.recovery?.recording?.(captured.entry.id));
          try {
            await store.recordAfter(captured.entry.id, result.after);
            tell('committed', result.after);
          } catch (error) {
            tell('uncertain');
            throw error;
          } finally {
            writePin.release();
          }
          return { id: captured.entry.id, afterSha256: result.after.exists ? result.after.sha256 : null };
        },
      },
    };
  }

  /**
   * v0.9.110 R1: a change about to create a file that does not exist. Its before state is exact (absent), so no bytes
   * are kept; the manifest records it, and how the change ended. Undefined when the change belongs to no request.
   */
  recordCreate(request: Pick<PreChangeCheckpointRequest, 'agentId' | 'requestId' | 'path' | 'physical'>): PreChangeCheckpoint | undefined {
    if (!request.requestId || !this.options.recovery) return undefined;
    const targetId = `create-${randomUUID()}`;
    const rootRequestId = request.requestId;
    this.observe(() => this.options.recovery?.captured({
      rootRequestId, agentId: request.agentId, targetId, displayPath: request.path, physicalTarget: request.physical,
      before: { kind: 'absent' }, coverage: 'exact',
    }));
    let settled = false;
    return {
      id: targetId,
      settle: async (result) => {
        if (settled) return undefined;
        settled = true;
        this.observe(() => this.options.recovery?.settled({ rootRequestId, targetId, outcome: result.kind,
          ...(result.kind === 'committed' ? { after: fileState(result.after) } : {}) }));
        return undefined;
      },
    };
  }

  /**
   * v0.9.110 R1: a change that goes ahead without a restore point is still in the request's manifest, with the before
   * state it was planned against (its hash, never bytes) and, once settled, what it left.
   */
  private observeUnkept(request: PreChangeCheckpointRequest, reason: string): { observe?: PreChangeCheckpoint } {
    if (!request.requestId || !this.options.recovery) return {};
    const before: HistoryFileState | undefined = request.expected
      ? { kind: 'file', sha256: request.expected.sha256, size: request.expected.size }
      : request.bytes ? { kind: 'file', sha256: createHash('sha256').update(request.bytes).digest('hex'), size: request.bytes.length } : undefined;
    if (!before) return {};
    const targetId = `unkept-${randomUUID()}`;
    const rootRequestId = request.requestId;
    this.observe(() => this.options.recovery?.captured({
      rootRequestId, agentId: request.agentId, targetId, displayPath: request.path, physicalTarget: request.physical,
      before, coverage: 'unknown', reason: `no restore point was kept: ${reason}`,
    }));
    let settled = false;
    return {
      observe: {
        id: targetId,
        settle: async (result) => {
          if (settled) return undefined;
          settled = true;
          this.observe(() => this.options.recovery?.settled({ rootRequestId, targetId, outcome: result.kind,
            ...(result.kind === 'committed' ? { after: fileState(result.after) } : {}) }));
          return undefined;
        },
      },
    };
  }

  /** Telling the manifest never breaks the change. */
  private observe(tell: () => void): void {
    try { tell(); } catch { /* the manifest is told best-effort; the change and its restore point stand */ }
  }

  /**
   * v0.9.110 H1: the observer is taking over the hold on a request's restore point (a favourite task's): the request's
   * pins stay until it has, also after the request ends.
   */
  private handOff(requestId: string, handoff: void | PromiseLike<unknown> | undefined): void {
    if (!handoff || typeof (handoff as PromiseLike<unknown>).then !== 'function') return;
    this.handoffs.set(requestId, (this.handoffs.get(requestId) ?? 0) + 1);
    const done = () => {
      const left = (this.handoffs.get(requestId) ?? 1) - 1;
      if (left > 0) this.handoffs.set(requestId, left);
      else this.handoffs.delete(requestId);
    };
    Promise.resolve(handoff).then(done, done);
  }

  /** Release the pins of requests that have ended, and whose restore points no observer is still taking over. */
  releaseEndedRequests(): void {
    for (const [requestId, pins] of [...this.requestPins]) {
      let running: boolean;
      try {
        running = this.options.isRequestRunning(requestId);
      } catch {
        running = true;
      }
      if (running || this.handoffs.has(requestId)) continue;
      for (const pin of pins.values()) pin.release();
      this.requestPins.delete(requestId);
    }
  }

  /** Pin the request's first restore point of this file until the request ends; undefined when it is not the first. */
  private holdForRequest(store: RawCheckpointStore, request: PreChangeCheckpointRequest, id: string): { release(): void } | undefined {
    if (!request.requestId) return undefined;
    const key = this.platform === 'win32' ? request.physical.toLowerCase() : request.physical;
    const pins = this.requestPins.get(request.requestId) ?? new Map<string, RawCheckpointPin>();
    if (pins.has(key)) return undefined;
    const pin = store.pin(id);
    if (!pin) return undefined;
    pins.set(key, pin);
    this.requestPins.set(request.requestId, pins);
    return {
      release: () => {
        if (pins.get(key) !== pin) return;
        pin.release();
        pins.delete(key);
        if (pins.size === 0 && this.requestPins.get(request.requestId!) === pins) this.requestPins.delete(request.requestId!);
      },
    };
  }
}

function fileState(state: RawFileState): HistoryFileState {
  return state.exists ? { kind: 'file', sha256: state.sha256, size: state.size } : { kind: 'absent' };
}

function errorText(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? (error instanceof Error ? error.message : String(error));
}
