import { gatewayCodeGuidance } from '../backend/gatewayErrorGuidance';
import {
  LiveTranscriptionTransport, liveClock, LIVE_PROTOCOL_REASON, type LiveTransportOptions, type LiveClock,
} from './LiveTranscriptionTransport';
import { boundedTranscriptionProviderMessage, redactSelectedSecret, selectedSecretForms } from './TranscriptionProviderReason';
import { liveRecord, validateLiveTranscriptionUsage, type LiveTranscriptionUsage } from './LiveTranscriptionUsage';

const CREATED = 'session.created';
const UPDATED = 'session.updated';
const COMMITTED = 'input_audio_buffer.committed';
const PREFIX = 'conversation.item.input_audio_transcription.';
const COMPLETE = PREFIX + 'completed';
const MALFORMED = 'Invalid Unode realtime event.';
const TEXT_LIMIT = 1_000_000;
export const LIVE_AUTHORITY_CHANGED = 'Live dictation authority changed.';
type Event = Record<string, unknown>;
type Timer = ReturnType<typeof setTimeout>;
interface Waiter {
  predicate: (event: Event) => boolean;
  resolve: (event: Event) => void;
  reject: (error: Error) => void;
  timer: Timer;
}

export interface LiveClientOptions extends LiveTransportOptions {
  model: 'gpt-live-transcribe';
  signal?: AbortSignal;
  guard: () => boolean;
  onFirstAppend?: () => void;
  onFailure?: (reason: string) => void;
  onTerminalUsage?: (usage: LiveTranscriptionUsage) => void;
  onPreview?: (text: string) => void;
}
export interface LiveTranscriptionResult {
  transcript: string;
  usage?: LiveTranscriptionUsage;
  submittedBytes: number;
  transcriptWithheld?: true;
}

function itemId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}
function index(value: unknown): number | undefined {
  return value === undefined ? 0 : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function gatewayReason(event: Event): string | undefined {
  const code = liveRecord(event.error)?.code;
  const guidance = gatewayCodeGuidance(code);
  if (guidance) return guidance;
  switch (code) {
    case 'realtime_transcription_error': return LIVE_PROTOCOL_REASON;
    case 'idle_timeout': return 'Unode live dictation idle timeout.';
    case 'session_max_duration': return 'Unode live dictation session duration limit reached.';
    case 'concurrent_session_limit': return 'Unode live dictation concurrent session limit reached.';
    case 'frame_too_large': return 'Unode live dictation frame limit exceeded.';
  }
  return undefined;
}

export class LiveTranscriptionClient {
  private options?: LiveClientOptions;
  private readonly clock: LiveClock;
  private transport?: LiveTranscriptionTransport;
  private phase: 'ready' | 'connecting' | 'listening' | 'flushing' | 'committing' | 'done' | 'failed' = 'ready';
  private failure?: Error;
  private pendingError?: string;
  private errorGrace?: Timer;
  private events: Event[] = [];
  private waiters = new Set<Waiter>();
  private previews = new Map<string, string>();
  private previewChars = 0;
  private completedChars = 0;
  private terminalUsageNotified = false;
  private forms: string[];
  private bytes = 0;
  private appendAttempted = false;
  private updateSent = false;
  private commitSent = false;
  private finishPromise?: Promise<LiveTranscriptionResult>;
  private rejectFlush?: (error: Error) => void;
  private readonly onAbort = () => this.cancel();

  constructor(options: LiveClientOptions) {
    this.options = options;
    this.clock = options.clock ?? liveClock;
    this.forms = selectedSecretForms(options.secret);
    if (options.signal?.aborted) this.cancel();
    else options.signal?.addEventListener('abort', this.onAbort, { once: true });
  }

  get submittedBytes(): number { return this.bytes; }
  get hasAttemptedAppend(): boolean { return this.appendAttempted; }
  get closed(): Promise<void> { return this.transport?.closed ?? Promise.resolve(); }

  private ensureCurrent(): void {
    if (this.failure) throw this.failure;
    if (this.phase === 'done') throw new Error('Unode live dictation already finished.');
    let current = false;
    try { current = !!this.options?.guard() && !this.options.signal?.aborted; } catch { /* fail closed */ }
    if (!current) throw this.fail(LIVE_AUTHORITY_CHANGED);
  }

  private cleanup(): void {
    if (this.errorGrace !== undefined) this.clock.clearTimeout(this.errorGrace);
    this.options?.signal?.removeEventListener('abort', this.onAbort);
    this.options = undefined;
    this.forms = [];
    this.events.length = 0;
    this.previews.clear();
    this.previewChars = 0;
    this.completedChars = 0;
  }

  private fail(reason: string): Error {
    if (this.failure) return this.failure;
    const error = new Error(reason);
    if (this.phase === 'done') return error;
    this.phase = 'failed';
    this.failure = error;
    for (const waiter of this.waiters) { this.clock.clearTimeout(waiter.timer); waiter.reject(error); }
    this.waiters.clear();
    this.rejectFlush?.(error);
    this.transport?.abort();
    const onFailure = this.options?.onFailure;
    this.cleanup();
    try { onFailure?.(reason); } catch { /* Accounting must not interfere with cleanup. */ }
    return error;
  }

  cancel(reason = 'Unode live dictation cancelled.'): void { this.fail(reason); }

  private waitFor(predicate: Waiter['predicate'], ms: number, reason: string): Promise<Event> {
    if (this.failure) return Promise.reject(this.failure);
    const previous = this.events.find(predicate);
    if (previous) return Promise.resolve(previous);
    return new Promise((resolve, reject) => {
      const timer = this.clock.setTimeout(() => this.fail(reason), ms);
      this.waiters.add({ predicate, resolve, reject, timer });
    });
  }

  private remember(event: Event): void {
    if (this.events.length >= 300) throw new Error(MALFORMED);
    this.events.push(event);
    const committed = this.events.find(e => e.type === COMMITTED);
    const completed = committed && this.events.find(e => e.type === COMPLETE && e.item_id === committed.item_id);
    if (completed && !this.terminalUsageNotified) {
      this.terminalUsageNotified = true;
      this.options?.onTerminalUsage?.(completed.usage as LiveTranscriptionUsage);
    }
    for (const waiter of this.waiters) {
      if (waiter.predicate(event)) {
        this.waiters.delete(waiter);
        this.clock.clearTimeout(waiter.timer);
        waiter.resolve(event);
      }
    }
  }

  private receive(text: string): void {
    if (!this.options || this.failure) return;
    try {
      const event = liveRecord(JSON.parse(text));
      if (!event || typeof event.type !== 'string' || !event.type) throw new Error(MALFORMED);
      const type = event.type;
      if (type === 'error' || type === PREFIX + 'failed') {
        const reason = gatewayReason(event);
        if (reason) { this.fail(reason); return; }
        if (!this.pendingError) {
          const message = liveRecord(event.error)?.message;
          const detail = typeof message === 'string' ? boundedTranscriptionProviderMessage(message, this.options.secret) : '';
          this.pendingError = 'Unode live dictation failed.' + (detail ? ' ' + detail : '');
          this.errorGrace = this.clock.setTimeout(() => this.fail(this.pendingError!), 1000);
        }
        return;
      }
      if (this.pendingError) return;
      if (type === CREATED || type === UPDATED) {
        const session = liveRecord(event.session);
        if ((event.session !== undefined && !session) ||
            (type === UPDATED && (!this.updateSent || (session?.type !== undefined && session.type !== 'transcription')))) throw new Error(MALFORMED);
        if (!this.events.some(e => e.type === type)) this.remember({ type });
      } else if (type === COMMITTED) {
        if (!this.commitSent || !itemId(event.item_id)) throw new Error(MALFORMED);
        if (!this.events.some(e => e.type === COMMITTED)) this.remember({ type, item_id: event.item_id });
      } else if (type === COMPLETE || type === PREFIX + 'delta') {
        const contentIndex = index(event.content_index);
        if (!itemId(event.item_id) || contentIndex === undefined) throw new Error(MALFORMED);
        const key = JSON.stringify([event.item_id, contentIndex]);
        const completed = this.events.some(e => e.type === COMPLETE && e.item_id === event.item_id);
        if (type === COMPLETE) {
          if (typeof event.transcript !== 'string') throw new Error(MALFORMED);
          if (!this.commitSent || completed) return;
          const committed = this.events.find(e => e.type === COMMITTED);
          if (committed && committed.item_id !== event.item_id) return;
          // Keep only sanitized bounded terminal fields, including usage if text is withheld.
          const withheld = event.transcript.length > TEXT_LIMIT;
          const transcript = withheld ? '' : redactSelectedSecret(event.transcript, this.forms);
          if (this.completedChars + transcript.length > TEXT_LIMIT) throw new Error(MALFORMED);
          this.completedChars += transcript.length;
          this.remember({ type, item_id: event.item_id,
            transcript,
            withheld, usage: validateLiveTranscriptionUsage(event) });
        } else {
          if (typeof event.delta !== 'string') throw new Error(MALFORMED);
          if (completed || (this.phase !== 'listening' && this.phase !== 'flushing' && this.phase !== 'committing')) return;
          if ((!this.previews.has(key) && this.previews.size >= 100) ||
              this.previewChars + event.delta.length > TEXT_LIMIT) throw new Error(MALFORMED);
          this.previewChars += event.delta.length;
          this.previews.set(key, (this.previews.get(key) ?? '') + event.delta);
          const preview = [...this.previews.values()].map(value => this.safePreview(value)).join('\n');
          this.options.onPreview?.(redactSelectedSecret(preview, this.forms));
        }
      }
    } catch { this.fail(MALFORMED); }
  }

  private safePreview(value: string): string {
    const clean = redactSelectedSecret(value, this.forms);
    let hold = 0;
    for (const form of this.forms) {
      for (let n = Math.min(form.length - 1, clean.length); n > hold; n--) {
        if (clean.endsWith(form.slice(0, n))) { hold = n; break; }
      }
    }
    return hold ? clean.slice(0, -hold) : clean;
  }

  private send(event: Event, beforeDispatch?: () => void): void {
    this.ensureCurrent();
    if (this.pendingError) return;
    try {
      if (!this.transport) throw new Error('Unode live dictation connection unavailable.');
      this.transport.send(JSON.stringify(event), () => this.fail('Unode live dictation send failed; result and charge may be unknown.'), beforeDispatch);
    } catch (error) {
      // The transport only emits fixed safe errors.
      throw this.fail(error instanceof Error ? error.message : 'Unode live dictation send failed.');
    }
    this.ensureCurrent();
  }

  async start(): Promise<void> {
    if (this.phase !== 'ready') throw this.failure ?? new Error('Unode live dictation already started.');
    this.ensureCurrent();
    this.phase = 'connecting';
    try {
      const model = this.options!.model;
      this.transport = new LiveTranscriptionTransport({ ...this.options!, onAttempt: () => {
        this.ensureCurrent();
        this.options?.onAttempt?.();
        this.ensureCurrent();
      } }, text => this.receive(text), reason => this.fail(reason), () => {
        if (this.pendingError || !this.commitSent) return false;
        const committed = this.events.find(e => e.type === COMMITTED);
        return !!committed && this.events.some(e => e.type === COMPLETE && e.item_id === committed.item_id);
      });
      if (this.failure) this.transport.abort();
      this.ensureCurrent();
      await this.waitFor(e => e.type === CREATED, 20_000, 'Unode live dictation connection timed out.');
      this.ensureCurrent();
      this.updateSent = true;
      this.send({ type: 'session.update', session: { type: 'transcription', audio: { input: {
        format: { type: 'audio/pcm', rate: 24000 }, transcription: { model }, turn_detection: null,
      } } } });
      await this.waitFor(e => e.type === UPDATED, 20_000, 'Unode live dictation session update timed out.');
      this.ensureCurrent();
      this.phase = 'listening';
    } catch (error) {
      // Constructor and transport failures are fixed messages; no raw socket exceptions escape.
      throw this.fail(error instanceof Error ? error.message : 'Unode live dictation connection failed.');
    }
  }

  append(pcm: Uint8Array): void {
    this.ensureCurrent();
    if (this.pendingError) return;
    if (this.phase !== 'listening' && this.phase !== 'flushing') throw this.fail('Unode live dictation is not accepting audio.');
    if (!pcm.byteLength || pcm.byteLength % 2 || pcm.byteLength > 4800 || this.bytes + pcm.byteLength > 2_880_000) {
      throw this.fail('Invalid Unode live dictation PCM packet.');
    }
    this.send({ type: 'input_audio_buffer.append', audio: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString('base64') }, () => {
      if (!this.appendAttempted) {
        try { this.options?.onFirstAppend?.(); } catch { throw this.fail('Unode live dictation cancelled.'); }
      }
      this.ensureCurrent();
      this.appendAttempted = true;
    });
    this.bytes += pcm.byteLength;
  }

  finish(releaseAndFlush: () => Promise<void>, verifyBeforeCommit?: () => Promise<void>): Promise<LiveTranscriptionResult> {
    if (this.finishPromise) return this.finishPromise;
    if (this.phase !== 'listening') {
      return Promise.reject(this.fail('Unode live dictation cancelled.'));
    }
    this.phase = 'flushing';
    this.finishPromise = this.finishOnce(releaseAndFlush, verifyBeforeCommit);
    return this.finishPromise;
  }

  private async finishOnce(releaseAndFlush: () => Promise<void>, verifyBeforeCommit?: () => Promise<void>): Promise<LiveTranscriptionResult> {
    let timer: Timer | undefined;
    try {
      this.ensureCurrent();
      await new Promise<void>((resolve, reject) => {
        this.rejectFlush = reject;
        timer = this.clock.setTimeout(() => this.fail('Unode live dictation release and flush timed out.'), 3000);
        Promise.resolve().then(() => { this.ensureCurrent(); return releaseAndFlush(); }).then(resolve,
          () => reject(this.fail('Unode live dictation release and flush failed.')));
      });
      if (timer !== undefined) this.clock.clearTimeout(timer);
      timer = undefined;
      this.rejectFlush = undefined;
      await verifyBeforeCommit?.();
      this.ensureCurrent();
      if (this.pendingError) await this.waitFor(() => false, 1000, this.pendingError);
      let result: LiveTranscriptionResult = { transcript: '', submittedBytes: this.bytes };
      if (this.bytes > 0) {
        this.phase = 'committing';
        this.commitSent = true;
        this.send({ type: 'input_audio_buffer.commit' });
        const ack = await this.waitFor(e => e.type === COMMITTED, 20_000, 'Unode live dictation commit timed out; outcome unknown.');
        this.ensureCurrent();
        const final = await this.waitFor(e => e.type === COMPLETE && e.item_id === ack.item_id, 30_000,
          'Unode live dictation completion timed out; outcome unknown.');
        this.ensureCurrent();
        result = { transcript: final.transcript as string, submittedBytes: this.bytes, usage: final.usage as LiveTranscriptionUsage,
          ...(final.withheld ? { transcriptWithheld: true as const } : {}) };
      }
      this.phase = 'done';
      this.cleanup();
      this.transport?.close();
      return result;
    } catch { throw this.failure ?? this.fail('Unode live dictation failed; outcome unknown.'); }
    finally {
      this.rejectFlush = undefined;
      if (timer !== undefined) this.clock.clearTimeout(timer);
    }
  }
}
