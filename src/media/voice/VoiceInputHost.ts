import { randomUUID } from 'node:crypto';
import type { RequestBoundary } from '../../backend/requestBoundary';
import { captureAudioMemory } from '../TranscriptionInput';
import { LIVE_AUTHORITY_CHANGED } from '../LiveTranscriptionClient';
import type { LivePreflight, LiveSession, TranscriptionHost, TranscriptionTask } from '../TranscriptionHost';
import { VOICE_PERMISSION_TIMEOUT_MS, VoiceCaptureError, type VoiceCaptureAdapter, type VoiceCaptureSession, type VoiceStreamCaptureSession } from './VoiceCaptureAdapter';
import { validVoiceWav, VOICE_BYTES_PER_SECOND, VOICE_MAX_SECONDS, VOICE_SAMPLE_RATE, VOICE_WAV_HEADER } from './VoiceCaptureProtocol';

import { LivePcmPacketizer } from './LivePcmPacketizer';
import { formatLiveUsd, liveDurationCost } from '../UnodeTranscriptionPricing';
import type { VoiceDictation } from '../../settings/AuthoritySettings';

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
const SAVED_KEY_REQUIRED = 'Voice needs an API key saved in UnodeAi.';
const MICROPHONE_PERMISSION_TIMEOUT = 'Waiting for microphone permission timed out. Try dictation again or type instead.';
// Each packet holds at most 100 ms (4,800 bytes) of output. Include packets under verification.
const LIVE_WAITING_PACKETS = 100;
const LIVE_DRAIN_MS = 10_000;
const LIVE_AUDIO_BACKLOG = 'Live dictation audio could not be sent fast enough.';
export const RELEASE_RETRY = 'Microphone release not yet confirmed. Click the microphone to check again.';
export const RELEASE_UNKNOWN = 'Microphone may still be in use. Reload the window and try again.';
export interface VoiceComposer {
  generation: string;
  agentId: string;
  current(): boolean;
  update(update: VoiceUpdate): void;
  preview?(sessionId: string, text: string): void;
}
interface Ports {
  capture: VoiceCaptureAdapter;
  transcription: Pick<TranscriptionHost, 'voicePreflight' | 'transcribe'>;
  streaming?: { selection(): VoiceDictation; transcription: Pick<TranscriptionHost, 'livePreflight' | 'openLive'> };
  savedKeyConnection?(agentId: string, live: boolean): Promise<string | undefined>;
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

export type VoiceStartOutcome = 'needs-setup' | 'os-dictation' | 'off' | 'unavailable' | 'busy' | 'starting';
interface StreamOwner {
  id: string; composer: VoiceComposer; abort: AbortController;
  phase: 'preflight' | 'ack' | 'microphone-permission' | 'authorizing' | 'acquiring' | 'listening' | 'finishing';
  lease: number; deadline: number; started: number; pin?: LivePreflight; remote?: LiveSession;
  capture?: VoiceStreamCaptureSession; opening: boolean; released: boolean; cancelling: boolean;
  releaseDeadline?: number; releaseStatus?: string; stopClock?: () => void;
  packetizer?: LivePcmPacketizer; queue: Buffer[]; draining?: Promise<void>; samples: number; submitted: number;
  checking: boolean; nextCheck: number; cap: boolean; connecting: boolean; attempted: boolean;
}

export class VoiceInputHost {
  // Live and legacy batch share the host-wide admission gate; neither path falls back to the other.
  private stream?: StreamOwner;
  private live?: Live;
  private disposed = false;
  private readonly now: () => number;
  constructor(private readonly ports: Ports) { this.now = ports.now ?? (() => performance.now()); }

  async availability(agentId: string): Promise<{ reason?: string; disclosure?: string; keySettingsConnection?: string }> {
    if (this.stream) return { reason: this.stream.releaseStatus ?? 'Voice input is busy.' };
    if (this.ports.streaming) {
      const choice = this.ports.streaming.selection();
      if (choice !== 'unode-realtime') return { reason: this.selectionReason(choice) };
      if (this.disposed || !agentId) return { reason: 'Voice input is unavailable.' };
      const capture = await this.ports.capture.availability();
      if (!capture.supported) return { reason: capture.reason };
      if (!this.ports.capture.startStream) return { reason: 'Live voice input is unavailable.' };
      const pin = await this.ports.streaming.transcription.livePreflight(agentId);
      if (this.stream || this.live) return { reason: 'Voice input is busy.' };
      if (pin) return { disclosure: this.liveDisclosure(pin) };
      return this.keyRepair(agentId, true, 'Choose a usable live transcription connection and API key in Settings > Providers.');
    }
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
    if (!pin || !this.limit(pin)) return this.keyRepair(agentId, false,
      'Choose a transcription model with a verified upload limit and API key in Agent Builder or Settings > Providers.');
    return { disclosure: this.disclosure(pin) };
  }

  private async keyRepair(agentId: string, live: boolean, fallback: string) {
    const keySettingsConnection = await this.ports.savedKeyConnection?.(agentId, live);
    return keySettingsConnection ? { reason: SAVED_KEY_REQUIRED, keySettingsConnection } : { reason: fallback };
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

  async start(composer: VoiceComposer): Promise<void | VoiceStartOutcome> {
    if (this.ports.streaming) return this.startStream(composer);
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
      if (!pin || !this.limit(pin)) {
        const repair = await this.keyRepair(composer.agentId, false, 'Choose a usable transcription model and API key.');
        this.end(live, 'error', repair.reason);
        return;
      }
      live.pin = pin; live.nextKeyCheck = this.now() + 1000; live.limit = this.limit(pin) * 1000; live.pending = false;
      this.emit(live, 'starting', 'Starting. ' + this.disclosure(pin));
    } catch { this.end(live, 'error', 'Voice input is unavailable.'); }
    finally {
      if (live.abort.signal.aborted && !live.session && live.releaseState !== 'unverifiable') this.end(live, 'idle', 'Voice input cancelled.');
    }
  }

  visible(generation: string, sessionId: string): void {
    const stream = this.matchStream(generation, sessionId);
    if (stream) {
      if (stream.phase === 'ack' && this.streamCurrent(stream) && this.now() < stream.deadline) {
        void this.openStream(stream);
      }
      return;
    }
    const live = this.match(generation, sessionId);
    if (!live || live.pending || live.acknowledged || live.state !== 'starting' || !this.current(live) || !live.pin) return;
    if (this.now() >= live.deadline) { this.cancelLive(live, 'Voice input timed out.'); return; }
    live.acknowledged = true;
    void this.open(live);
  }

  heartbeat(generation: string, sessionId: string): void {
    const stream = this.matchStream(generation, sessionId);
    if (stream && this.streamCurrent(stream)) stream.lease = this.now() + 3000;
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
          else if (reason !== 'cap') { if (live.session) void this.release(live, this.captureFailureStatus(reason)); else this.cancelLive(live, this.captureFailureStatus(reason)); } },
      });
      if (!this.current(live)) { await this.release(live); return; }
      if (live.cap) { live.pending = false; void this.finalize(live); }
    } catch (error) {
      if (error instanceof VoiceCaptureError && error.code === 'release-unconfirmed') {
        this.unverifiable(live);
      } else {
        this.end(live, 'error', this.captureFailureStatus(error instanceof VoiceCaptureError ? error.code : 'failed'));
      }
    } finally {
      live.opening = false;
      if (live.state !== 'stopping') live.pending = false;
      if (live.abort.signal.aborted && !live.session && live.releaseState !== 'unverifiable') this.end(live, 'idle', 'Voice input cancelled.');
    }
  }

  stop(generation: string, sessionId: string): void {
    const stream = this.matchStream(generation, sessionId);
    if (stream) {
      if (stream.phase === 'listening' && stream.capture) void this.finishStream(stream);
      else if (stream.phase !== 'finishing') this.cancelStream(stream);
      return;
    }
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
      await this.release(live, this.captureFailureStatus(error instanceof VoiceCaptureError ? error.code : 'failed'));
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
        + ('gatewayGuidance' in result && result.gatewayGuidance ? ' ' + result.gatewayGuidance : '')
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

  cancel(generation?: string, sessionId?: string, origin?: 'user'): void {
    const stream = this.stream;
    if (stream && (generation === undefined || stream.composer.generation === generation) && (sessionId === undefined || stream.id === sessionId)) {
      this.cancelStream(stream, undefined, origin);
    }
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


  private selectionReason(choice: VoiceDictation): string {
    switch (choice) {
      case 'unset':
      case 'off': return 'Set up in Settings > Providers > Voice input.';
      case 'os-dictation': return 'OS dictation selected.';
      default: return 'Live voice input is unavailable.';
    }
  }

  private liveDisclosure(pin: LivePreflight): string {
    const price = pin.quote
      ? formatLiveUsd(liveDurationCost(pin.quote, 1)) + '/s; estimated ' + formatLiveUsd(liveDurationCost(pin.quote, 60)) + ' for 60 seconds'
        + (pin.quote.stale ? ' (stale estimate)' : '')
      : 'Price estimate unavailable';
    return 'Live dictation sends microphone audio while you speak to Unode (' + pin.route.model + ') at '
      + new URL(pin.route.endpointBase).host + ', up to 60 seconds. ' + price
      + '; charges may occur even if cancelled or no text returns. Stop to finish; Cancel discards text but cannot undo transmission. Nothing goes to chat until Send.';
  }

  private matchStream(generation: string, id: string): StreamOwner | undefined {
    const owner = this.stream;
    return owner?.id === id && owner.composer.generation === generation ? owner : undefined;
  }

  private streamCurrent(owner: StreamOwner): boolean {
    return this.stream === owner && !owner.abort.signal.aborted && owner.composer.current()
      && this.now() < owner.lease && this.ports.streaming?.selection() === 'unode-realtime'
      && (!owner.pin || owner.pin.current());
  }

  private streamUpdate(owner: StreamOwner, state: VoiceState, status: string, text?: string): void {
    if (this.stream === owner && owner.composer.current()) owner.composer.update({
      sessionId: owner.id, generation: owner.composer.generation, state, status,
      elapsedMs: owner.started < 0 ? 0 : Math.min(60_000, Math.max(0, this.now() - owner.started)),
      limitMs: 60_000, ...(text === undefined ? {} : { text }),
    });
  }

  private async startStream(composer: VoiceComposer): Promise<VoiceStartOutcome> {
    if (this.disposed || !composer.current() || !composer.agentId) return 'unavailable';
    if (this.stream || this.live) {
      if (this.stream?.releaseStatus === RELEASE_RETRY) this.ports.capture.reobserveRelease?.(this.stream.id);
      if (this.stream?.composer.generation !== composer.generation || this.stream.releaseStatus) composer.update({
        sessionId: randomUUID(), generation: composer.generation, state: 'error',
        status: this.stream?.releaseStatus ?? 'Voice input is busy.', elapsedMs: 0, limitMs: 0 });
      return 'busy';
    }
    const choice = this.ports.streaming!.selection();
    if (choice !== 'unode-realtime') return choice === 'unset' ? 'needs-setup' : choice;
    const owner: StreamOwner = { id: randomUUID(), composer, abort: new AbortController(), phase: 'preflight',
      lease: this.now() + 3000, deadline: this.now() + 10_000, started: -1, opening: false, released: true,
      cancelling: false, queue: [], samples: 0, submitted: 0, checking: false, nextCheck: this.now() + 1000, cap: false, connecting: false, attempted: false };
    this.stream = owner;
    this.ports.changed?.(composer.generation);
    const schedule = this.ports.schedule ?? (tick => { const timer = setInterval(tick, 250); return () => clearInterval(timer); });
    owner.stopClock = schedule(() => this.tickStream(owner));
    try {
      const availability = await this.ports.capture.availability();
      if (!this.streamCurrent(owner)) { this.cancelStream(owner); return 'unavailable'; }
      if (!availability.supported || !this.ports.capture.startStream) {
        this.cancelStream(owner, availability.supported ? 'Live voice input is unavailable.' : availability.reason); return 'unavailable';
      }
      const pin = await this.ports.streaming!.transcription.livePreflight(composer.agentId);
      if (!this.streamCurrent(owner) || !pin || !pin.current()) {
        const repair = await this.keyRepair(composer.agentId, true, 'Choose a usable live transcription connection and API key in Settings > Providers.');
        this.cancelStream(owner, repair.reason); return 'unavailable';
      }
      owner.pin = pin; owner.phase = 'ack'; owner.deadline = this.now() + 10_000;
      this.streamUpdate(owner, 'starting', 'Starting. ' + this.liveDisclosure(pin));
      return 'starting';
    } catch { this.cancelStream(owner, 'Live voice input is unavailable.'); return 'unavailable'; }
  }

  private async openStream(owner: StreamOwner): Promise<void> {
    try {
      const capture = this.ports.capture;
      if (capture.authorizeStream) {
        owner.phase = 'microphone-permission'; owner.deadline = this.now() + VOICE_PERMISSION_TIMEOUT_MS;
        this.streamUpdate(owner, 'starting', 'Waiting for microphone permission. Choose a response if your system asks, or Cancel.');
        if (!this.streamCurrent(owner)) { this.cancelStream(owner); return; }
        try { await capture.authorizeStream(owner.abort.signal); }
        catch (error) {
          this.cancelStream(owner, this.now() >= owner.deadline ? MICROPHONE_PERMISSION_TIMEOUT
            : this.captureFailureStatus(error instanceof VoiceCaptureError ? error.code : 'device-unavailable'));
          return;
        }
        if (!this.streamCurrent(owner)) { this.cancelStream(owner); return; }
        if (this.now() >= owner.deadline) { this.cancelStream(owner, MICROPHONE_PERMISSION_TIMEOUT); return; }
      }
      owner.phase = 'authorizing'; owner.deadline = Infinity;
      this.streamUpdate(owner, 'starting', 'Authorizing and connecting live dictation.');
      if (!this.streamCurrent(owner)) { this.cancelStream(owner); return; }
      owner.connecting = true;
      const request = this.ports.beginRequest(owner.composer.agentId, owner.abort.signal);
      // openLive owns approvals, phase deadlines, reservation and request settlement.
      owner.remote = await this.ports.streaming!.transcription.openLive({
        agentId: owner.composer.agentId, requestId: request.requestId, boundary: request.boundary,
        signal: owner.abort.signal, current: () => this.streamCurrent(owner), visibleAck: () => owner.phase !== 'preflight' && owner.phase !== 'ack',
        finishRequest: request.finish,
        onAttempt: () => { owner.attempted = true; },
        onPreview: text => {
          if (!this.streamCurrent(owner)) return;
          const start = Math.max(0, text.length - 1000);
          const first = text.charCodeAt(start);
          const previous = text.charCodeAt(start - 1);
          const splitsPair = first >= 0xdc00 && first <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff;
          owner.composer.preview?.(owner.id, text.slice(start + (splitsPair ? 1 : 0)));
        },
        onFailure: reason => { owner.attempted = true; this.cancelStream(owner, reason); },
      }, owner.pin!);
      if (!this.streamCurrent(owner) || !await owner.remote.current() || !this.streamCurrent(owner)) {
        owner.remote.cancel(); this.cancelStream(owner); return;
      }
      owner.phase = 'acquiring'; owner.deadline = this.now() + 10_000;
      this.streamUpdate(owner, 'starting', 'Connecting to microphone.');
      if (!this.streamCurrent(owner)) { this.cancelStream(owner); return; }
      owner.opening = true; owner.released = false;
      owner.packetizer = new LivePcmPacketizer(packet => this.enqueueStream(owner, packet));
      try {
        owner.capture = await this.ports.capture.startStream!({ sessionId: owner.id, maxSamples: 60 * VOICE_SAMPLE_RATE,
          maxBytes: 60 * VOICE_BYTES_PER_SECOND, maxMs: 60_000, signal: owner.abort.signal }, {
          ready: () => {
            if (!this.streamCurrent(owner) || owner.phase !== 'acquiring' || this.now() >= owner.deadline) { this.cancelStream(owner); return; }
            owner.phase = 'listening'; owner.started = this.now(); owner.deadline = owner.started + 60_000;
            this.streamUpdate(owner, 'recording', 'Listening. Stop to finish or Cancel.');
          },
          pcm: pcm => {
            if (!this.streamCurrent(owner) || owner.released || !['acquiring', 'listening', 'finishing'].includes(owner.phase)) {
              this.cancelStream(owner, LIVE_AUTHORITY_CHANGED); throw new Error('Inactive capture');
            }
            owner.samples += pcm.length / 2;
            try { owner.packetizer!.push(pcm); } catch (error) { this.cancelStream(owner, 'Invalid live capture.'); throw error; }
          },
          ended: reason => {
            if (reason !== 'cap') { this.cancelStream(owner, this.captureFailureStatus(reason)); return; }
            owner.cap = true;
            if (owner.phase === 'listening' && owner.capture) void this.finishStream(owner);
          },
        });
      } catch (error) {
        owner.released = !(error instanceof VoiceCaptureError && error.code === 'release-unconfirmed');
        if (!owner.released) this.streamReleaseUnknown(owner);
        throw new Error(owner.released ? this.captureFailureStatus(error instanceof VoiceCaptureError ? error.code : 'failed') : RELEASE_UNKNOWN);
      } finally { owner.opening = false; }
      if (!this.streamCurrent(owner)) { this.cancelStream(owner); void this.releaseStream(owner); return; }
      if (owner.cap) void this.finishStream(owner);
    } catch (error) {
      this.cancelStream(owner, error instanceof Error ? error.message : 'Live dictation failed.');
    } finally {
      owner.connecting = false;
      if (owner.abort.signal.aborted) this.clearStream(owner);
    }
  }

  private enqueueStream(owner: StreamOwner, packet: Buffer): void {
    if (!this.streamCurrent(owner)) {
      this.cancelStream(owner, LIVE_AUTHORITY_CHANGED); throw new Error('Live audio unavailable');
    }
    if (owner.queue.length >= LIVE_WAITING_PACKETS) {
      this.cancelStream(owner, LIVE_AUDIO_BACKLOG); throw new Error('Live audio unavailable');
    }
    // The packetizer lends its buffer synchronously.
    owner.queue.push(Buffer.from(packet));
    if (!owner.draining) owner.draining = Promise.resolve().then(() => this.drainStream(owner));
  }

  private async drainStream(owner: StreamOwner): Promise<void> {
    try {
      while (owner.queue.length) {
        if (!this.streamCurrent(owner)) throw new Error(LIVE_AUTHORITY_CHANGED);
        // Keep the checked prefix in the queue for the memory bound and cancellation wipe.
        // Anything arriving during the check belongs to the next batch.
        const batch = owner.queue.slice();
        owner.submitted += await owner.remote!.appendBatch(batch, () => {
          if (owner.phase === 'finishing' && this.now() >= owner.deadline) {
            throw new Error(owner.released ? LIVE_AUDIO_BACKLOG : 'Live dictation timed out.');
          }
        });
        for (const packet of owner.queue.splice(0, batch.length)) packet.fill(0);
      }
    } catch (error) {
      this.cancelStream(owner, error instanceof Error ? error.message : 'Live dictation audio transmission failed.');
    } finally { owner.draining = undefined; }
  }

  private async finishStream(owner: StreamOwner): Promise<void> {
    if (owner.phase !== 'listening' || !owner.capture) return;
    if (!this.streamCurrent(owner)) { this.cancelStream(owner, LIVE_AUTHORITY_CHANGED); return; }
    const stoppedAt = this.now();
    owner.phase = 'finishing'; owner.deadline = stoppedAt + 3000;
    owner.releaseDeadline = stoppedAt + 5000;
    this.streamUpdate(owner, 'stopping', 'Finishing live dictation.');
    let audio: Awaited<ReturnType<VoiceStreamCaptureSession['stop']>>;
    try {
      // Start native release immediately, even if the remote finish authority check is pending.
      audio = await owner.capture.stop();
    } catch (error) {
      this.cancelStream(owner, this.captureFailureStatus(error instanceof VoiceCaptureError ? error.code : 'failed'));
      return;
    }
    try {
      owner.released = true; owner.capture = undefined;
      if (owner.abort.signal.aborted) this.clearStream(owner);
      if (!this.streamCurrent(owner)) throw new Error(LIVE_AUTHORITY_CHANGED);
      if (this.now() >= owner.deadline || audio.samples !== owner.samples) throw new Error(this.captureFailureStatus('failed'));
      try { owner.packetizer!.finish(); }
      catch { throw new Error(this.captureFailureStatus('failed')); }
      // Preserve the release deadline. Pending authorization gets its own bounded drain time.
      owner.deadline = stoppedAt + LIVE_DRAIN_MS;
      await owner.draining;
      if (!this.streamCurrent(owner)) throw new Error(LIVE_AUTHORITY_CHANGED);
      if (this.now() >= owner.deadline) throw new Error(LIVE_AUDIO_BACKLOG);
      if (owner.submitted !== Math.floor(3 * audio.samples / 2) * 2) throw new Error(this.captureFailureStatus('failed'));
      owner.deadline = Infinity;
      const result = await owner.remote!.finish(async () => {
        this.streamUpdate(owner, 'transcribing', 'Waiting for final transcription.');
      });
      if (!this.streamCurrent(owner)) { this.cancelStream(owner, LIVE_AUTHORITY_CHANGED); return; }
      if (result.transcriptWithheld || result.transcript.length > 1_000_000) this.streamUpdate(owner, 'error', 'Dictation was withheld. Existing draft kept.');
      else if (result.transcript.trim()) this.streamUpdate(owner, 'complete', 'Review the dictated text before sending.', result.transcript);
      else this.streamUpdate(owner, 'complete', 'No speech transcribed.');
      this.clearStream(owner);
    } catch (error) { this.cancelStream(owner, error instanceof Error ? error.message : 'Live dictation failed.'); }
  }

  private tickStream(owner: StreamOwner): void {
    if (this.stream !== owner) return;
    if (owner.abort.signal.aborted) {
      if (owner.releaseDeadline !== undefined && this.now() >= owner.releaseDeadline && !owner.released) {
        owner.releaseDeadline = undefined; owner.releaseStatus = RELEASE_RETRY;
        this.streamUpdate(owner, 'error', RELEASE_RETRY); this.ports.changed?.();
      }
      return;
    }
    if (!this.streamCurrent(owner)) { this.cancelStream(owner, LIVE_AUTHORITY_CHANGED); return; }
    if (this.now() >= owner.deadline) {
      if (owner.phase === 'listening' && owner.capture) void this.finishStream(owner);
      else if (owner.phase === 'finishing' && owner.released) this.cancelStream(owner, LIVE_AUDIO_BACKLOG);
      else this.cancelStream(owner, owner.phase === 'microphone-permission' ? MICROPHONE_PERMISSION_TIMEOUT : 'Live dictation timed out.');
      return;
    }
    if (owner.phase === 'listening') this.streamUpdate(owner, 'recording', 'Listening. Stop to finish or Cancel.');
    if (owner.pin && !owner.checking && this.now() >= owner.nextCheck) {
      owner.nextCheck = this.now() + 1000; owner.checking = true;
      void (owner.remote ? owner.remote.current() : owner.pin.credentialsCurrent()).then(ok => {
        if (!ok) this.cancelStream(owner, LIVE_AUTHORITY_CHANGED);
      }, () => this.cancelStream(owner, LIVE_AUTHORITY_CHANGED)).finally(() => { owner.checking = false; });
    }
  }

  private cancelStream(owner: StreamOwner, status = 'Live dictation cancelled.', origin?: 'user'): void {
    if (this.stream !== owner || owner.abort.signal.aborted) return;
    owner.abort.abort(); owner.remote?.cancel(); owner.packetizer?.cancel();
    for (const packet of owner.queue.splice(0)) packet.fill(0);
    const mayHaveCost = !!owner.remote || owner.attempted;
    if (mayHaveCost && !status.includes('charge may have occurred') && !status.includes('charge may be unknown')) status += ' A charge may have occurred.';
    this.streamUpdate(owner, origin === 'user' && !mayHaveCost ? 'idle' : 'error', status);
    if (!owner.released && !owner.releaseStatus) owner.releaseDeadline ??= this.now() + 5000;
    void this.releaseStream(owner);
  }

  private async releaseStream(owner: StreamOwner): Promise<void> {
    if (owner.opening || owner.cancelling) return;
    if (owner.capture) {
      owner.cancelling = true;
      try { await owner.capture.cancel(); owner.capture = undefined; owner.released = true; }
      catch { this.streamReleaseUnknown(owner); }
    }
    this.clearStream(owner);
  }

  private streamReleaseUnknown(owner: StreamOwner): void {
    owner.releaseStatus = RELEASE_UNKNOWN; owner.releaseDeadline = undefined;
    this.streamUpdate(owner, 'error', RELEASE_UNKNOWN); this.ports.changed?.();
  }

  private clearStream(owner: StreamOwner): void {
    if (this.stream !== owner || !owner.released || owner.opening || owner.connecting) return;
    owner.stopClock?.(); owner.packetizer?.cancel();
    this.stream = undefined; this.ports.changed?.();
  }
  private captureFailureStatus(reason: VoiceCaptureError['code'] | 'failed'): string {
    switch (reason) {
      case 'permission-denied': return this.ports.capture.permissionDeniedMessage ?? 'Microphone access was denied.';
      case 'no-microphone': return 'No microphone found. Connect a microphone and try again, or type instead.';
      case 'device-unavailable': return 'Microphone is unavailable. Check the connected device and try again, or type instead.';
      case 'device-lost': return 'Microphone connection was lost. Try again or type instead.';
      case 'cancelled': return 'Voice input cancelled.';
      default: return 'Recording could not be finalized.';
    }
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
