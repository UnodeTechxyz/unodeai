import type { Message } from '../types';

/** Only explicitly display-only traffic is eligible; mixed or unknown shapes remain barriers. */
export function ordinaryLogMessage(message: Message): boolean {
  if ((message.type === 'broadcast.info' || message.type === 'system.heartbeat')
    && !message.correlationId && Object.keys(message.payload).every(key => key === 'instruction')) return true;
  if (message.type !== 'task.status' || message.priority !== 'low' || !message.correlationId) return false;
  const { instruction, metadata } = message.payload;
  if (!metadata || !Object.keys(message.payload).every(key => key === 'instruction' || key === 'metadata')
    || !Object.keys(metadata).every(key => ['activity', 'activityIdentity', 'turnEpoch', 'phase', 'progress'].includes(key))
    || typeof metadata.activity !== 'string' || typeof metadata.turnEpoch !== 'number'
    || !Number.isSafeInteger(metadata.turnEpoch) || metadata.turnEpoch < 0
    || ('activityIdentity' in metadata && typeof metadata.activityIdentity !== 'string')
    || ('phase' in metadata && metadata.phase !== 'tool-running')) return false;
  if (!('progress' in metadata)) return instruction === metadata.activity;
  const progress = metadata.progress as Record<string, unknown> | undefined;
  if (!progress || typeof progress !== 'object' || Array.isArray(progress)) return false;
  if (progress.source === 'tool') {
    return progress.observed === true && instruction === metadata.activity
      && Object.keys(progress).every(key => key === 'source' || key === 'observed');
  }
  return progress.source === 'heartbeat' && progress.observed === false && !('phase' in metadata)
    && instruction === 'Still working: ' + metadata.activity
    && typeof progress.observedToolActions === 'number' && Number.isSafeInteger(progress.observedToolActions)
    && progress.observedToolActions > 0
    && Object.keys(progress).every(key => ['source', 'observed', 'observedToolActions'].includes(key));
}

interface WriteSlot<T> {
  capture: () => T;
  ordinary: boolean;
  acknowledged: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

/** One writer/key lane, with at most one active and one supersedable cumulative write. */
export class PersistenceLane<T> {
  private timer?: ReturnType<typeof setTimeout>;
  private capture?: () => T;
  private count = 0;
  private inFlight?: WriteSlot<T>;
  private queued?: WriteSlot<T>;
  private closing = false;
  constructor(private readonly write: (value: T) => void | PromiseLike<void>,
    private readonly degraded: (error: unknown) => void) {}

  isIdle(): boolean { return !this.capture && !this.inFlight && !this.queued; }

  private report(error: unknown): void {
    try { this.degraded(error); } catch { /* Reporting cannot block the ordered lane. */ }
  }

  ordinary(capture: () => T): void {
    if (this.closing) {
      void this.barrier(capture()).catch(() => undefined);
      return;
    }
    // A due ordinary write captures the latest projection when storage is ready.
    if (this.queued?.ordinary) {
      this.queued.capture = capture;
      return;
    }
    this.capture = capture;
    if (++this.count >= 32) { void this.flush(); return; }
    if (!this.timer) this.timer = setTimeout(() => { void this.flush(); }, 250);
  }

  cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.capture = undefined;
    this.count = 0;
  }

  barrier(value: T): Promise<void> {
    this.cancel();
    const revision = structuredClone(value);
    return this.enqueue(() => revision, false);
  }

  /** A cumulative live projection can wait to be copied until its write starts. */
  barrierCapture(capture: () => T): Promise<void> {
    this.cancel();
    return this.enqueue(() => structuredClone(capture()), false);
  }

  private enqueue(capture: () => T, ordinary: boolean): Promise<void> {
    if (this.queued) {
      this.queued.capture = capture;
      this.queued.ordinary = ordinary;
      return this.queued.acknowledged;
    }
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const acknowledged = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
    const slot = { capture, ordinary, acknowledged, resolve, reject };
    if (this.inFlight) this.queued = slot;
    else this.start(slot);
    return acknowledged;
  }

  private start(slot: WriteSlot<T>): void {
    this.inFlight = slot;
    const finish = () => {
      this.inFlight = undefined;
      const next = this.queued;
      this.queued = undefined;
      if (next) this.start(next);
    };
    const fail = (error: unknown) => {
      this.report(error);
      slot.reject(error);
      finish();
    };
    let pending: Promise<void>;
    try {
      const revision = slot.ordinary ? structuredClone(slot.capture()) : slot.capture();
      const write = () => this.write(revision);
      pending = Promise.resolve(write());
    } catch (error) { pending = Promise.reject(error); }
    void pending.then(() => { slot.resolve(); finish(); }, fail);
  }

  flush(): Promise<void> {
    const capture = this.capture;
    if (capture) {
      this.cancel();
      return this.enqueue(capture, true).catch(() => undefined);
    }
    return (this.queued ?? this.inFlight)?.acknowledged.catch(() => undefined) ?? Promise.resolve();
  }

  close(): Promise<void> {
    this.closing = true;
    return this.flush();
  }
}
