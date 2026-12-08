import { randomUUID } from 'node:crypto';
import type { RequestBoundary } from '../../backend/requestBoundary';
import { captureAudioMemory } from '../TranscriptionInput';
import type { TranscriptionHost, TranscriptionTask } from '../TranscriptionHost';
import { VoiceCaptureError, type VoiceCaptureAdapter, type VoiceCaptureSession } from './VoiceCaptureAdapter';
import { validVoiceWav, VOICE_BYTES_PER_SECOND, VOICE_MAX_SECONDS, VOICE_SAMPLE_RATE, VOICE_WAV_HEADER } from './VoiceCaptureProtocol';

type Pin = NonNullable<Awaited<ReturnType<TranscriptionHost['voicePreflight']>>>;
export type VoiceState = 'starting' | 'recording' | 'stopping' | 'ready-to-transcribe' | 'transcribing' | 'complete' | 'error' | 'idle';
export interface VoiceUpdate {
  sessionId: string;
  generation: string;
  state: VoiceState;
  status: string;
  elapsedMs: number;
  limitMs: number;
  text?: string;
}
export const RELEASE_RETRY = 'Microphone release not yet confirmed. Click the microphone to check again.';
export const RELEASE_UNKNOWN = 'Microphone may still be in use. Reload the window and try again.';
export interface VoiceComposer {
  generation: string;
  agentId: string;
  current(): boolean;
  update(update: VoiceUpdate): void;
}
interface Ports {
  capture: VoiceCaptureAdapter;
  transcription: Pick<TranscriptionHost, 'voicePreflight' | 'transcribe'>;
  beginRequest(agentId: string, signal: AbortSignal): { requestId: string; boundary: RequestBoundary; finish(): void };
  changed?: (excludeGeneration?: string) => void;
  now?: () => number;
  schedule?: (tick: () => void) => () => void;
}
interface Live {
  id: string; composer: VoiceComposer; abort: AbortController; state: VoiceState;
  deadline: number; lease: number; limit: number; started: number; acknowledged: boolean;
  pin?: Pin; session?: VoiceCaptureSession; wav?: Buffer; pending: boolean;
  cancelPending: boolean; cap: boolean; input?: Awaited<ReturnType<typeof captureAudioMemory>>; opening?: boolean; checkingKey?: boolean; nextKeyCheck?: number; cancellationDeadline?: number; releaseState?: 'active' | 'releasing' | 'confirmed' | 'observing' | 'unverifiable'; stopClock?: () => void;
}

export class VoiceInputHost {
  private live?: Live;
  private disposed = false;
  private readonly now: () => number;
  constructor(private readonly ports: Ports) { this.now = ports.now ?? (() => performance.now()); }

  async availability(agentId: string): Promise<{ reason?: string; disclosure?: string }> {
    if (this.disposed) return { reason: 'Voice input is unavailable.' };
    if (this.live?.releaseState === 'observing') return { reason: RELEASE_RETRY };
    if (this.live?.releaseState === 'unverifiable') return { reason: RELEASE_UNKNOWN };
    if (this.live) return { reason: 'Voice input is busy.' };
    const capture = await this.ports.capture.availability();
    if (!capture.supported) return { reason: capture.reason };
    if (this.live) return { reason: 'Voice input is busy.' };
    if (!agentId) return { reason: 'Select a member first.' };
    const pin = await this.ports.transcription.voicePreflight(agentId);
    if (this.live) return { reason: 'Voice input is busy.' };
    if (!pin || !this.limit(pin)) return { reason: 'Choose a transcription model with a verified upload limit and API key in Agent Builder or Settings > Providers.' };
    return { disclosure: this.disclosure(pin) };
  }

  private limit(pin: Pin): number {
    const route = pin.route;
    return Math.max(0, Math.floor(Math.min(VOICE_MAX_SECONDS, route.contract?.maxInputSeconds ?? VOICE_MAX_SECONDS,
      route.contract?.wholeRecordingMaxSeconds ?? VOICE_MAX_SECONDS,
      ((route.verifiedLimit ?? 0) - VOICE_WAV_HEADER) / VOICE_BYTES_PER_SECOND)));
  }

  private disclosure(pin: Pin): string {
    return 'Records locally. Stop and transcribe may upload audio to ' + new URL(pin.route.contract?.url ?? pin.route.endpointBase).host
      + ' (' + pin.route.model + ') and incur charges. Nothing is sent to chat until Send.';
  }

  private emit(live: Live, state: VoiceState, status: string, text?: string): void {
    live.state = state;
    if (live.composer.current()) live.composer.update({ sessionId: live.id, generation: live.composer.generation, state,
      status, elapsedMs: Math.max(0, Math.min(live.limit, this.now() - live.started)), limitMs: live.limit, ...(text === undefined ? {} : { text }) });
  }

  private current(live: Live): boolean {
    return this.live === live && !live.abort.signal.aborted && live.composer.current()
      && this.now() < live.lease && (!live.pin || live.pin.current());
  }

  async start(composer: VoiceComposer): Promise<void> {
    if (!this.disposed && composer.current() && this.live?.releaseState === 'observing') {
      this.ports.capture.reobserveRelease?.(this.live.id);
      composer.update({ sessionId: this.live.id, generation: composer.generation, state: 'error',
        status: RELEASE_RETRY, elapsedMs: 0, limitMs: 0 });
      this.ports.changed?.();
      return;
    }
    if (this.live || this.disposed || !composer.current() || !composer.agentId) {
      if (composer.current() && this.live?.composer.generation !== composer.generation) {
        composer.update({ sessionId: randomUUID(), generation: composer.generation, state: 'error',
          status: this.live ? 'Voice input is busy.' : 'Voice input is unavailable.', elapsedMs: 0, limitMs: 0 });
      }
      return;
    }
    const now = this.now();
    const live: Live = { id: randomUUID(), composer, abort: new AbortController(), state: 'starting',
      lease: now + 3000, deadline: now + 10_000, limit: 0, started: now, acknowledged: false, pending: true, cancelPending: false, cap: false };
    this.live = live;
    this.ports.changed?.(composer.generation);
    const schedule = this.ports.schedule ?? (tick => { const timer = setInterval(tick, 250); return () => clearInterval(timer); });
    live.stopClock = schedule(() => this.tick(live));
    try {
      const capture = await this.ports.capture.availability();
      if (!capture.supported) { this.end(live, 'error', capture.reason); return; }
      if (!this.current(live)) return;
      const pin = await this.ports.transcription.voicePreflight(composer.agentId);
      if (!this.current(live)) return;
      if (!pin || !this.limit(pin)) { this.end(live, 'error', 'Choose a usable transcription model and API key.'); return; }
      live.pin = pin; live.nextKeyCheck = this.now() + 1000; live.limit = this.limit(pin) * 1000; live.pending = false;
      this.emit(live, 'starting', 'Starting. ' + this.disclosure(pin));
    } catch { this.end(live, 'error', 'Voice input is unavailable.'); }
    finally {
      if (live.abort.signal.aborted && !live.session && live.releaseState !== 'unverifiable') this.end(live, 'idle', 'Voice input cancelled.');
    }
  }

  visible(generation: string, sessionId: string): void {
    const live = this.match(generation, sessionId);
    if (!live || live.pending || live.acknowledged || live.state !== 'starting' || !this.current(live) || !live.pin) return;
    if (this.now() >= live.deadline) { this.cancelLive(live, 'Voice input timed out.'); return; }
    live.acknowledged = true;
    void this.open(live);
  }

  heartbeat(generation: string, sessionId: string): void {
    const live = this.match(generation, sessionId);
    if (live && this.current(live)) live.lease = this.now() + 3000;
  }

  private match(generation: string, sessionId: string): Live | undefined {
    const live = this.live;
    return live?.composer.generation === generation && live.id === sessionId ? live : undefined;
  }

  private async open(live: Live): Promise<void> {
    live.pending = true;
    try {
      if (!await live.pin?.credentialsCurrent() || !this.current(live) || this.now() >= live.deadline) { this.cancelLive(live); return; }
      live.nextKeyCheck = this.now() + 1000;
      const maxSamples = live.limit / 1000 * VOICE_SAMPLE_RATE;
      live.opening = true;
      live.releaseState = 'active';
      live.session = await this.ports.capture.start({ sessionId: live.id, maxSamples,
        maxBytes: maxSamples * 2, maxMs: live.limit, signal: live.abort.signal }, {
        ready: () => {
          if (!this.current(live) || live.state !== 'starting' || this.now() >= live.deadline) { this.cancelLive(live); return; }
          live.started = this.now(); live.deadline = live.started + live.limit;
          this.emit(live, 'recording', 'Recording. Stop and transcribe or Cancel.');
        },
        ended: reason => { if (reason === 'cap' && (live.state === 'recording' || live.state === 'stopping')) { live.cap = true; if (live.session && live.state === 'recording') void this.finalize(live); }
          else if (reason !== 'cap') { if (live.session) void this.release(live, captureFailureStatus(reason)); else this.cancelLive(live, captureFailureStatus(reason)); } },
      });
      if (!this.current(live)) { await this.release(live); return; }
      if (live.cap) { live.pending = false; void this.finalize(live); }
    } catch (error) {
      if (error instanceof VoiceCaptureError && error.code === 'release-unconfirmed') {
        this.unverifiable(live);
      } else {
        this.end(live, 'error', captureFailureStatus(error instanceof VoiceCaptureError ? error.code : 'failed'));
      }
    } finally {
      live.opening = false;
      if (live.state !== 'stopping') live.pending = false;
      if (live.abort.signal.aborted && !live.session && live.releaseState !== 'unverifiable') this.end(live, 'idle', 'Voice input cancelled.');
    }
  }

  stop(generation: string, sessionId: string): void {
    const live = this.match(generation, sessionId);
    if (!live) return;
    if (live.state === 'starting' || (live.state === 'recording' && !live.session)) this.cancelLive(live);
    else if (live.state === 'recording') {
      if (this.now() >= live.deadline) live.cap = true;
      void this.finalize(live);
    }
  }

  private async finalize(live: Live): Promise<void> {
    if (!live.session || live.state !== 'recording') return;
    if (!this.current(live)) { this.cancelLive(live); return; }
    live.pending = true; live.deadline = this.now() + 5000;
    live.releaseState = 'releasing'; live.cancellationDeadline = live.deadline;
    this.emit(live, 'stopping', 'Stopping recording.');
    try {
      const audio = await live.session.stop();
      live.session = undefined;
      live.releaseState = 'confirmed'; live.cancellationDeadline = undefined;
      live.pending = false;
      if (!this.current(live) || this.now() >= live.deadline) {
        audio.wav.fill(0);
        this.end(live, 'idle', 'Voice input cancelled or timed out.'); return;
      }
      if (!validVoiceWav(audio.wav, audio.samples, live.limit / 1000 * VOICE_SAMPLE_RATE)) {
        audio.wav.fill(0); this.end(live, 'error', 'Recording is empty or invalid.'); return;
      }
      live.wav = audio.wav;
      live.deadline = this.now() + 30_000;
      this.emit(live, 'ready-to-transcribe', live.cap ? 'Limit reached. Transcribe recording or Cancel.' : 'Recording stopped.');
      if (!live.cap) await this.upload(live);
    } catch (error) {
      await this.release(live, captureFailureStatus(error instanceof VoiceCaptureError ? error.code : 'failed'));
    }
  }

  transcribe(generation: string, sessionId: string): void {
    const live = this.match(generation, sessionId);
    if (live?.state === 'ready-to-transcribe') void this.upload(live);
  }

  private async upload(live: Live): Promise<void> {
    if (!live.wav || !live.pin || live.state !== 'ready-to-transcribe') return;
    if (!this.current(live) || this.now() >= live.deadline) { this.cancelLive(live, 'Voice input timed out or changed.'); return; }
    live.pending = true; live.deadline = this.now() + 120_000;
    this.emit(live, 'transcribing', 'Transcribing. This may incur a charge.');
    const pin = live.pin;
    let request: ReturnType<Ports['beginRequest']> | undefined;
    let input: Awaited<ReturnType<typeof captureAudioMemory>> | undefined;
    try {
      if (!await pin.credentialsCurrent() || !this.current(live)) { this.cancelLive(live); return; }
      request = this.ports.beginRequest(live.composer.agentId, live.abort.signal);
      const task: TranscriptionTask = {
        agentId: live.composer.agentId, origin: { kind: 'composer-dictation', requestId: request.requestId },
        boundary: request.boundary, signal: live.abort.signal, current: () => this.current(live), credentialsCurrent: pin.credentialsCurrent,
        prepare: async (limit, seconds) => live.input = input = await captureAudioMemory(live.wav!, limit, seconds, () => this.current(live), live.abort.signal),
      };
      const result = await this.ports.transcription.transcribe(task);
      if (!this.current(live)) return;
      if (this.now() >= live.deadline) { this.cancelLive(live, 'Voice input timed out.'); return; }
      if (result.state === 'succeeded' && result.transcript.text.length > 1_000_000) this.emit(live, 'error', 'Dictation exceeds the text limit. Existing draft kept.');
      else if (result.state === 'succeeded' && result.transcript.text.trim()) this.emit(live, 'complete', 'Review the dictated text before sending.', result.transcript.text);
      else this.emit(live, 'error', voiceFailureStatus(result.state)
        + ('mayHaveCost' in result && result.mayHaveCost ? ' A charge may have occurred.' : ''));
    } catch { if (this.current(live)) this.emit(live, 'error', 'Transcription failed. A charge may have occurred.'); }
    finally { input?.dispose(); live.input = undefined; request?.finish(); this.end(live); }
  }

  private tick(live: Live): void {
    if (this.live !== live) return;
    if (live.abort.signal.aborted) {
      if (live.cancellationDeadline !== undefined && this.now() >= live.cancellationDeadline) {
        live.cancellationDeadline = undefined;
        live.releaseState = 'observing';
        live.stopClock?.();
        this.emit(live, 'error', RELEASE_RETRY);
        this.ports.changed?.();
      }
      return;
    }
    if (!this.current(live)) { this.cancelLive(live); return; }
    if (this.now() >= live.deadline) {
      if (live.state === 'recording') { live.cap = true; if (live.session) void this.finalize(live); else this.cancelLive(live); }
      else this.cancelLive(live, 'Voice input timed out.');
      if (live.abort.signal.aborted && live.cancellationDeadline !== undefined && this.now() >= live.cancellationDeadline) this.tick(live);
    } else if (live.state === 'recording') this.emit(live, 'recording', 'Recording. Stop and transcribe or Cancel.');
    if (live.pin && !live.checkingKey && this.now() >= (live.nextKeyCheck ?? 0)) {
      live.nextKeyCheck = this.now() + 1000;
      live.checkingKey = true;
      void live.pin.credentialsCurrent().then(ok => { if (!ok) this.cancelLive(live); }, () => this.cancelLive(live))
        .finally(() => { live.checkingKey = false; });
    }
  }

  cancel(generation?: string, sessionId?: string): void {
    const live = this.live;
    if (live && (generation === undefined || live.composer.generation === generation) && (sessionId === undefined || live.id === sessionId)) this.cancelLive(live);
  }

  private cancelLive(live: Live, status = 'Voice input cancelled.'): void {
    if (this.live !== live || live.abort.signal.aborted) return;
    if (live.state === 'transcribing') status += ' A charge may have occurred.';
    const transcribing = live.state === 'transcribing';
    live.abort.abort();
    live.input?.dispose();
    live.wav?.fill(0);
    if (live.session || live.opening) { live.releaseState = 'releasing'; live.cancellationDeadline ??= this.now() + 5000; }
    else live.stopClock?.();
    this.emit(live, live.session || live.pending && live.state !== 'transcribing' ? 'stopping' : 'idle', status);
    if (live.session) void this.release(live);
    else if (!live.pending || !live.opening && !transcribing) this.end(live, 'idle', status);
  }

  private async release(live: Live, status?: string): Promise<void> {
    if (this.live !== live || live.cancelPending) return;
    live.cancelPending = true;
    if (!live.abort.signal.aborted) {
      live.abort.abort(); live.releaseState = 'releasing'; live.cancellationDeadline ??= this.now() + 5000;
    }
    try { await live.session?.cancel(); live.session = undefined; live.releaseState = 'confirmed'; this.end(live, status ? 'error' : 'idle', status ?? 'Voice input cancelled.'); }
    catch { this.unverifiable(live); }
  }

  private unverifiable(live: Live): void {
    if (this.live !== live) return;
    live.releaseState = 'unverifiable';
    live.cancellationDeadline = undefined;
    live.stopClock?.();
    this.emit(live, 'error', RELEASE_UNKNOWN);
    this.ports.changed?.();
  }

  private end(live: Live, state?: VoiceState, status?: string): void {
    if (this.live !== live) return;
    live.stopClock?.();
    live.wav?.fill(0); live.wav = undefined;
    if (state && status) this.emit(live, state, status);
    this.live = undefined;
    this.ports.changed?.();
  }

  dispose(): void { this.disposed = true; this.cancel(); }
}

function voiceFailureStatus(state: Awaited<ReturnType<TranscriptionHost['transcribe']>>['state']): string {
  switch (state) {
    case 'succeeded': return 'No speech transcribed.';
    case 'refused': return 'Transcription was not authorized or reached a request limit.';
    case 'unavailable': return 'Transcription is unavailable. Check the selected model and connection in Settings > Providers.';
    case 'format-refused': return 'The selected provider refused the WAV recording. Type instead or choose a different transcription model.';
    case 'duration-limit': return 'The provider refused the recording duration.';
    case 'incomplete': return 'Transcription was incomplete. No text was inserted.';
    case 'withheld': return 'Transcription was withheld. No text was inserted.';
    case 'outcome-unknown': return 'The transcription outcome is unknown. No text was inserted; it was not retried.';
    case 'service-failed': return 'The transcription service failed.';
  }
}

function captureFailureStatus(reason: string): string {
  switch (reason) {
    case 'permission-denied': return 'Microphone access was denied. In Windows Settings > Privacy & security > Microphone, enable Microphone access and Let desktop apps access your microphone, then try again.';
    case 'device-unavailable': return 'Microphone is unavailable. Check the connected device and try again, or type instead.';
    case 'device-lost': return 'Microphone connection was lost. Try again or type instead.';
    case 'cancelled': return 'Voice input cancelled.';
    default: return 'Recording could not be finalized.';
  }
}
