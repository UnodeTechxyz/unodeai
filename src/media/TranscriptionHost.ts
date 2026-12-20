import { randomUUID } from 'node:crypto';
import { reservePaidRequest, awaitRequestBoundary, type RequestBoundary } from '../backend/requestBoundary';
import { hostToolRefusalDetail } from '../backend/toolSummary';
import { formatUsd } from '../models/spend/Money';
import type { PinnedPrice } from '../models/spend/PriceResolver';
import type { TranscriptionMethod } from '../models/MediaModelSelection';
import { sendChatAudioTranscription, type ChatAudioShape } from './ChatAudioTranscription';
import type { MediaEgressRequest } from './MediaEgress';
import { TRANSCRIPTION_DURATION_MESSAGE, TRANSCRIPTION_MAX_BYTES, TRANSCRIPTION_MAX_SECONDS } from './TranscriptionAudio';
import { TranscriptionInputError, type TranscriptionInput } from './TranscriptionInput';
import { sendUnodeTranscription, type TranscriptionOutcome, type TranscriptionPart, type TranscriptionPartOutcome } from './UnodeTranscription';
import { liveDurationCost, type LiveDurationQuote, unodeTranscriptionCost } from './UnodeTranscriptionPricing';
import type { RecordingGroup } from './TranscriptionFormats';

import type { LiveTranscriptionRoute } from './DeclaredTranscriptionRoute';
import { LIVE_AUTHORITY_CHANGED, LiveTranscriptionClient, type LiveTranscriptionResult } from './LiveTranscriptionClient';
import { MAC_PROXY_READ_REASON } from './voice/platform/darwin-arm64/LiveProxyPlatform';
import { liveTranscriptionEndpoint, LIVE_PROXY_REASON, type LiveProxyAdmission, type LiveSocketFactory } from './LiveTranscriptionTransport';
import { WINDOWS_PROXY_READ_REASON } from './voice/platform/win32-x64/LiveProxyPlatform';
import type { LiveTranscriptionUsage } from './LiveTranscriptionUsage';
import { BUILTIN_UNODE_ENDPOINT, UNODE_PROFILE_REVISION } from '../routes/BuiltinUnodeEndpoint';

export interface LiveOperation {
  operationId: string;
  route: LiveTranscriptionRoute;
  quote?: LiveDurationQuote;
}
export interface LiveOutcome {
  state: 'succeeded' | 'failed' | 'cancelled';
  mayHaveCost: true;
  submittedBytes: number;
  usage?: LiveTranscriptionUsage;
}
export interface LiveTask {
  agentId: string;
  requestId: string;
  signal: AbortSignal;
  boundary: RequestBoundary;
  current(): boolean;
  visibleAck(): boolean;
  finishRequest(): void;
  onAttempt?(): void;
  onPreview?(text: string): void;
  onFailure?(reason: string): void;
}
export interface LivePreflight {
  readonly route: LiveTranscriptionRoute;
  readonly quote?: LiveDurationQuote;
  current(): boolean;
  credentialsCurrent(): Promise<boolean>;
}
export interface LiveSession {
  appendBatch(packets: readonly Uint8Array[], beforeSend?: () => void): Promise<number>;
  finish(releaseAndFlush: () => Promise<void>): Promise<LiveTranscriptionResult>;
  cancel(): void;
  current(): Promise<boolean>;
}
export interface LiveHostPorts {
  route(agentId: string): LiveTranscriptionRoute | undefined;
  quote(route: LiveTranscriptionRoute): LiveDurationQuote | undefined;
  proxy: LiveProxyAdmission;
  refreshProxy?(consentUrl: string): Promise<void>;
  modelEgress(route: LiveTranscriptionRoute, task: LiveTask, url: string): Promise<void>;
  audioEgress(request: MediaEgressRequest, task: LiveTask): Promise<void>;
  egressCurrent(route: LiveTranscriptionRoute, url: string): boolean;
  started(task: LiveTask, operation: LiveOperation): void;
  settled(operation: LiveOperation, outcome: LiveOutcome): void;
  receipt(record: { operationId: string; agentId: string; requestId: string; connectionId: string; connectionRevision: number;
    endpointBase: string; model: string; filename: 'Live dictation'; byteCount: number; outcome: { state: LiveOutcome['state']; mayHaveCost: true } }): void;
  factory?: LiveSocketFactory;
}

export interface TranscriptionRoute {
  readonly connectionId: string;
  readonly connectionLabel?: string;
  readonly revision: number;
  readonly endpointBase: string;
  readonly model: string;
  readonly method?: TranscriptionMethod;
  /**
   * The selected multipart route's URL, response format and limits. Absent for the built-in Unode route.
   */
  readonly contract?: { url: string; responseFormat: 'text' | 'json' | 'verbose_json'; maxInputSeconds: number;
    contractRevision: number; wholeRecordingMaxSeconds?: number };
  readonly secretName: string;
  readonly verifiedLimit?: number;
}

export type TranscriptionTask = ({ readonly turnId: string; readonly origin?: { kind: 'tool-turn' } }
  | { readonly turnId?: never; readonly origin: { kind: 'composer-dictation'; requestId: string } }) & {
  readonly agentId: string;
  readonly signal: AbortSignal;
  boundary?: RequestBoundary;
  current(): boolean;
  credentialsCurrent?(): Promise<boolean>;
  /**
   * Capture the recording within the chosen route's whole-recording limits. v0.9.111 (slice C2b): a declared source
   * has the 25,000,000-byte cap and no time limit, because each request is one part within its own limits.
   */
  prepare(verifiedLimit: number, maxSeconds: number): Promise<TranscriptionInput | undefined>;
}

export interface TranscriptionOperation {
  operationId: string;
  route: TranscriptionRoute;
  audioSeconds?: number;
  price?: PinnedPrice;
}
export type SentTranscriptionOutcome = Exclude<TranscriptionPartOutcome, { state: 'refused' }>;
type TranscriptionResult = Exclude<TranscriptionOutcome, { state: 'refused' | 'unavailable' }>;

type TranscriptionReceipt = {
  operationId: string;
  agentId: string;
  turnId?: string;
  connectionId: string;
  connectionRevision: number;
  endpointBase: string;
  model: string;
  filename: string;
  byteCount: number;
  sha256?: string;
  requestId?: string;
  outcome: (Exclude<TranscriptionResult, { state: 'succeeded' }>
    | Omit<Extract<TranscriptionResult, { state: 'succeeded' }>, 'transcript'>) & { providerMessage?: never };
};

interface Ports {
  live?: LiveHostPorts;
  route(agentId: string): TranscriptionRoute | undefined;
  secret(name: string): Promise<string | undefined>;
  environmentKeyAvailable?(name: string, agentId: string): boolean;
  modelEgress(route: TranscriptionRoute, task: TranscriptionTask, url: string): Promise<void>;
  audioEgress(request: MediaEgressRequest, task: TranscriptionTask): Promise<void>;
  egressCurrent(route: TranscriptionRoute, url: string): boolean;
  chatPrice?(route: TranscriptionRoute): PinnedPrice | undefined;
  uploadResponse?(request: MediaEgressRequest): void;
  activity(task: TranscriptionTask, text: string): void;
  started?(task: TranscriptionTask, operation: TranscriptionOperation): void;
  settled?(operation: TranscriptionOperation, outcome: SentTranscriptionOutcome): void;
  receipt(record: TranscriptionReceipt): void;
  fetch?: typeof fetch;
}

type SentMetadata = {
  operationId: string;
  filename: string;
  byteCount: number;
  model: string;
  receiver: string;
};
type Result = (TranscriptionResult & { media: SentMetadata; providerConnection?: string }) | Extract<TranscriptionOutcome, { state: 'refused' | 'unavailable' }>;

type Refused = Extract<TranscriptionOutcome, { state: 'refused' }>;

function routeKey(route: TranscriptionRoute): string {
  return JSON.stringify([route.connectionId, route.revision, route.endpointBase, route.model,
    route.method ?? 'transcription-endpoint', route.contract?.url, route.contract?.contractRevision]);
}

export class TranscriptionHost {
  private readonly livePins = new WeakMap<LivePreflight, { agentId: string; clear(): void }>();
  private readonly formatRefusals = new Map<string, Set<RecordingGroup>>();
  private readonly chatShapes = new Map<string, ChatAudioShape>();

  constructor(private readonly ports: Ports) {}

  /** Pin an exact host route, quote and credential without discovery or I/O to the gateway. */
  async livePreflight(agentId: string): Promise<LivePreflight | undefined> {
    const live = this.ports.live;
    const route = live?.route(agentId);
    if (!live || !route || route.connectionId !== 'unode' || route.model !== 'gpt-live-transcribe'
      || route.method !== 'realtime' || route.contractVersion !== 1 || route.maxSeconds !== 60 || route.pcmSampleRate !== 24000
      || route.endpointBase !== BUILTIN_UNODE_ENDPOINT.base || route.revision !== UNODE_PROFILE_REVISION || route.secretName !== 'UNODE_API_KEY') return;
    const pin = JSON.stringify(route);
    const current = () => JSON.stringify(live.route(agentId)) === pin;
    let key = await this.ports.secret(route.secretName);
    if (!key?.trim() || !current()) return;
    let quote: LiveDurationQuote | undefined;
    try { quote = live.quote(route); } catch { /* No applicable price is an explicit unavailable estimate. */ }
    const preflight = Object.freeze({ route: Object.freeze({ ...route }), quote: quote && Object.freeze({ ...quote }), current,
      credentialsCurrent: async () => !!key && current() && await this.ports.secret(route.secretName) === key && !!key && current() });
    this.livePins.set(preflight, { agentId, clear: () => { key = undefined; } });
    return preflight;
  }

  /** The visible acknowledgement belongs to the caller's pinned preflight. No socket until every gate passes. */
  async openLive(task: LiveTask, pin: LivePreflight): Promise<LiveSession> {
    const live = this.ports.live;
    const route = pin.route;
    const issued = this.livePins.get(pin);
    let key: string | undefined;
    let attempted = false;
    let terminalUsage: LiveTranscriptionUsage | undefined;
    let cancelled = false;
    let settled = false;
    let client: LiveTranscriptionClient | undefined;
    let release: (() => void) | undefined;
    let proxyTimer: ReturnType<typeof setTimeout> | undefined;
    const lifetime = new AbortController();
    const operation: LiveOperation = { operationId: 'transcription-' + randomUUID(), route, quote: pin.quote };
    const settle = (state: LiveOutcome['state'], usage?: LiveTranscriptionUsage) => {
      if (settled) return;
      settled = true;
      lifetime.abort();
      clearTimeout(proxyTimer);
      task.signal.removeEventListener('abort', abort);
      issued?.clear();
      key = undefined;
      try {
        if (!attempted) { release?.(); return; }
        const submittedBytes = client?.submittedBytes ?? 0;
        const outcome: LiveOutcome = { state, mayHaveCost: true, submittedBytes, usage: usage ?? terminalUsage };
        try { live?.settled(operation, outcome); } catch { /* Visibility cannot change outcome. */ }
        try { live?.receipt({ operationId: operation.operationId, agentId: task.agentId, requestId: task.requestId,
          connectionId: route.connectionId, connectionRevision: route.revision, endpointBase: route.endpointBase,
          model: route.model, filename: 'Live dictation', byteCount: submittedBytes, outcome: { state, mayHaveCost: true } }); }
        catch { /* History is best effort. */ }
      } finally { task.finishRequest(); }
    };
    const abort = () => { cancelled = true; client?.cancel(); settle('cancelled'); };
    const refused = () => new Error('Unode live dictation cancelled.');
    try {
      if (!live || !task.boundary || !task.requestId || issued?.agentId !== task.agentId || !this.livePins.delete(pin) || task.signal.aborted) throw refused();
      task.signal.addEventListener('abort', abort, { once: true });
      const url = liveTranscriptionEndpoint(route.endpointBase).consentUrl;
      const current = () => !settled && !cancelled && !task.signal.aborted && task.current() && task.visibleAck() && pin.current()
        && JSON.stringify(live.route(task.agentId)) === JSON.stringify(route);
      const proxy = () => { if (live.proxy(url) !== 'direct') throw new Error(LIVE_PROXY_REASON); };
      key = await this.ports.secret(route.secretName);
      const check = async () => {
        if (!current()) throw refused();
        if (!attempted && live.refreshProxy) await live.refreshProxy(url);
        try { if (!current() || !key?.trim() || !await pin.credentialsCurrent() || await this.ports.secret(route.secretName) !== key || !current()) throw refused(); }
        catch { throw refused(); }
        proxy();
      };
      await check();
      await live.modelEgress(route, task, url);
      await check();
      if (await awaitRequestBoundary(task.boundary, 'effect', { tool: 'transcribe_audio', signal: task.signal }) !== 'proceed') throw refused();
      await check();
      const request: MediaEgressRequest = { host: new URL(url).host, provider: 'Unode (gpt-live-transcribe)',
        kind: 'transcription', mediaClass: 'audio', byteCount: 2_880_000, quantityBasis: 'maximum',
        ...(pin.quote ? { estimatedInputCostUsd: Number(liveDurationCost(pin.quote, 60)) / 1e9,
          liveRate: { nanoUsdPerSecond: pin.quote.nanoUsdPerSecond, sourceDate: pin.quote.sourceDate, basis: pin.quote.basis, stale: pin.quote.stale } } : {}) };
      await live.audioEgress(request, task);
      await check();
      const guard = () => current() && live.egressCurrent(route, url) && live.proxy(url) === 'direct';
      if (!guard()) throw refused();
      const reservation = await reservePaidRequest(task.boundary, { tool: 'transcribe_audio', signal: task.signal });
      if (reservation.status !== 'reserved') throw refused();
      release = reservation.release;
      if (settled) { release(); throw refused(); }
      await check();
      if (!guard()) throw refused();
      // Refresh at most once per second, with only one read in flight. Appends use
      // the last qualified result; a changed or unreadable proxy cancels the stream.
      const scheduleProxyRefresh = () => {
        if (!live.refreshProxy || settled) return;
        proxyTimer = setTimeout(async () => {
          try {
            await live.refreshProxy!(url);
            if (settled) return;
            if (!guard()) { client?.cancel(LIVE_AUTHORITY_CHANGED); return; }
            scheduleProxyRefresh();
          } catch { if (!settled) client?.cancel(LIVE_AUTHORITY_CHANGED); }
        }, 1000);
      };
      client = new LiveTranscriptionClient({ baseUrl: route.endpointBase, model: route.model, secret: key!,
        signal: task.signal, admission: live.proxy, factory: live.factory, guard,
        onAttempt: () => {
          attempted = true;
          try { task.onAttempt?.(); } catch { /* Status is best effort. */ }
          scheduleProxyRefresh();
          try { live.started(task, operation); } catch { /* Best effort. */ }
        },
        onFirstAppend: () => this.ports.uploadResponse?.(request),
        onPreview: task.onPreview,
        onTerminalUsage: usage => { terminalUsage = usage; },
        onFailure: reason => {
          settle(cancelled || task.signal.aborted ? 'cancelled' : 'failed');
          if (attempted) task.onFailure?.(reason.includes('charge may be unknown') ? reason : reason + '\nA charge may have occurred.');
        },
      });
      await client.start();
      const active = client;
      const verify = async (finishCheck = false) => {
        const checked = async () => { await check(); if (!guard()) throw refused(); };
        let interrupt!: () => void;
        let deadline: ReturnType<typeof setTimeout> | undefined;
        const interrupted = new Promise<never>((_, reject) => {
          interrupt = () => reject(refused());
          lifetime.signal.addEventListener('abort', interrupt, { once: true });
          // A secret store read cannot be cancelled. Bound finish checks separately from the audio flush.
          if (finishCheck) deadline = setTimeout(() => reject(new Error('Live dictation authority check timed out.')), 10_000);
        });
        try {
          await Promise.race([checked().catch(() => { throw new Error(LIVE_AUTHORITY_CHANGED); }), interrupted]);
        } catch (error) {
          active.cancel(error instanceof Error ? error.message : LIVE_AUTHORITY_CHANGED);
          throw error;
        } finally {
          lifetime.signal.removeEventListener('abort', interrupt);
          clearTimeout(deadline);
        }
      };
      let finishing: Promise<LiveTranscriptionResult> | undefined;
      await verify();
      return {
        appendBatch: async (packets, beforeSend) => {
          try {
            await verify();
            beforeSend?.();
            const before = active.submittedBytes;
            for (const packet of packets) active.append(packet);
            return active.submittedBytes - before;
          } catch (error) {
            const reason = error instanceof Error ? error.message : 'Unode live dictation failed.';
            active.cancel(reason);
            throw new Error(liveChargeNotice(reason));
          }
        },
        finish: releaseAndFlush => finishing ??= (async () => {
          try {
            await verify(true);
            const result = await active.finish(releaseAndFlush, () => verify(true));
            // A valid completion settles even when the caller no longer accepts the draft.
            await verify(true);
            settle(result.transcriptWithheld ? 'failed' : 'succeeded', result.usage);
            return result;
          } catch (error) {
            const reason = error instanceof Error ? error.message : 'Unode live dictation failed.';
            active.cancel(reason);
            settle('failed');
            throw new Error(liveChargeNotice(reason));
          }
        })(),
        cancel: abort,
        current: async () => { try { await verify(); return true; } catch { return false; } },
      };
    } catch (error) {
      client?.cancel();
      settle(task.signal.aborted ? 'cancelled' : 'failed');
      if (attempted && error instanceof Error) throw new Error(liveChargeNotice(error.message));
      if (error instanceof Error && [LIVE_PROXY_REASON, WINDOWS_PROXY_READ_REASON, MAC_PROXY_READ_REASON].includes(error.message)) throw error;
      throw refused();
    }
  }

  formatRefusalsFor(route: TranscriptionRoute): Set<RecordingGroup> {
    const key = routeKey(route);
    const remembered = this.formatRefusals.get(key) ?? new Set<RecordingGroup>();
    this.formatRefusals.set(key, remembered);
    return remembered;
  }

  async voiceSavedKeyConnection(agentId: string, live: boolean): Promise<string | undefined> {
    const routeFor = () => live ? this.ports.live?.route(agentId) : this.ports.route(agentId);
    const route = routeFor();
    if (!route || !this.ports.environmentKeyAvailable?.(route.secretName, agentId)) return;
    if ((await this.ports.secret(route.secretName))?.trim() || JSON.stringify(route) !== JSON.stringify(routeFor())) return;
    return route.connectionId;
  }

  /** Local preflight: no network, provider discovery or permission prompt. */
  async voicePreflight(agentId: string): Promise<{ route: TranscriptionRoute; current(): boolean; credentialsCurrent(): Promise<boolean> } | undefined> {
    const route = this.ports.route(agentId);
    if (!route || !this.availableFor(agentId)) return undefined;
    const pin = JSON.stringify(route);
    const current = () => JSON.stringify(this.ports.route(agentId)) === pin;
    const key = await this.ports.secret(route.secretName);
    if (!key?.trim() || !current()) return undefined;
    return { route: { ...route, contract: route.contract && { ...route.contract } }, current,
      credentialsCurrent: async () => current() && await this.ports.secret(route.secretName) === key && current() };
  }

  availableFor(agentId: string): boolean {
    const route = this.ports.route(agentId);
    const limit = route?.verifiedLimit;
    return typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 12;
  }

  async transcribe(task: TranscriptionTask): Promise<Result> {
    if (task.signal.aborted) return { state: 'refused', mayHaveCost: false, reason: 'stopped' };
    const route = this.ports.route(task.agentId);
    if (!route) return { state: 'unavailable',
      message: hostToolRefusalDetail('Choose an audio model in Agent Builder → Media models or Settings → Providers → Defaults. For a custom endpoint, open the gateway’s Edit… flow in Settings → Providers.') };
    const limit = route.verifiedLimit;
    if (limit === undefined || !Number.isSafeInteger(limit) || limit < 12) {
      return { state: 'unavailable', message: route.contract
        ? hostToolRefusalDetail('The transcription upload limit for this connection is not known yet.')
        : hostToolRefusalDetail('The Unode transcription upload limit is awaiting gateway verification.') };
    }
    const method = route.method ?? 'transcription-endpoint';
    const chatAudio = method === 'chat-audio';
    const admitted = () => {
      const active = this.ports.route(task.agentId);
      return !task.signal.aborted && task.current() && active?.connectionId === route.connectionId
        && active.revision === route.revision && active.endpointBase === route.endpointBase && active.model === route.model
        && (active.method ?? 'transcription-endpoint') === method
        && active.contract?.url === route.contract?.url && active.contract?.contractRevision === route.contract?.contractRevision
        && active.secretName === route.secretName && active.verifiedLimit === limit;
    };
    const refused = { state: 'refused', mayHaveCost: false } as const;
    if (!admitted()) return refused;
    let audio: TranscriptionInput | undefined;
    try {
      audio = chatAudio ? await task.prepare(TRANSCRIPTION_MAX_BYTES, TRANSCRIPTION_MAX_SECONDS)
        : route.contract ? await task.prepare(TRANSCRIPTION_MAX_BYTES, route.contract.wholeRecordingMaxSeconds ?? Number.POSITIVE_INFINITY)
          : await task.prepare(limit, TRANSCRIPTION_MAX_SECONDS);
    } catch (error) {
      if (!(error instanceof TranscriptionInputError)) throw error;
      const message = error.code === 'audio-size-unsupported'
        ? (error.byteLimit ?? TRANSCRIPTION_MAX_BYTES) === TRANSCRIPTION_MAX_BYTES
          ? hostToolRefusalDetail('Transcription accepts at most 25,000,000 bytes per recording. Split the recording into smaller parts, each 25 minutes or less and within the upload size limit.')
          : hostToolRefusalDetail('This recording exceeds the connection’s upload size limit. Split the recording into smaller parts, each 25 minutes or less and within the upload size limit.')
        : error.code === 'audio-duration-unsupported' ? TRANSCRIPTION_DURATION_MESSAGE
        : error.code === 'audio-format-unsupported' ? hostToolRefusalDetail('Choose a readable recording: WAV, MP3, AAC in M4A/MP4, Opus in WebM or Ogg, Vorbis in Ogg, or FLAC.')
        : error.code === 'audio-damaged' ? hostToolRefusalDetail('This recording is damaged or incomplete, so a complete transcript cannot be made. Export it again and retry.')
        : error.code === 'audio-reader-unavailable' ? hostToolRefusalDetail('The recording reader in this installation could not run, so nothing was uploaded. Reload the window and retry; if it persists, reinstall UnodeAi.')
          : hostToolRefusalDetail('The recording changed or its read access expired. Reopen the task before requesting transcription.');
      return { state: 'unavailable', message };
    }
    if (!audio || !admitted() || !await audio.current()) return refused;
    const recording = audio;
    const secret = await this.ports.secret(route.secretName);
    if (!admitted()) return refused;
    if (!secret?.trim()) return { state: 'unavailable',
      message: this.ports.environmentKeyAvailable?.(route.secretName, task.agentId)
        ? hostToolRefusalDetail('Voice needs an API key saved in UnodeAi. Open Settings > Providers and choose the transcription provider.')
        : route.contract || chatAudio
        ? hostToolRefusalDetail('Set the API key on this connection\u2019s card in Settings → Providers.')
        : hostToolRefusalDetail('Set the API key on the Unode card in Settings → Providers.') };
    const endpointUrl = route.contract?.url ?? route.endpointBase + '/audio/transcriptions';
    const receiver = new URL(route.endpointBase).host;
    const connection = route.connectionLabel ?? (route.contract || chatAudio ? route.connectionId : 'Unode');
    const upload = (url: string): MediaEgressRequest => ({ host: new URL(url).host,
      provider: `${chatAudio ? connection : route.contract ? route.connectionId : 'Unode'} (${route.model})`,
      kind: 'transcription', mediaClass: 'audio', byteCount: recording.bytes.length });
    const current = (url: string) => admitted() && this.ports.egressCurrent(route, url);
    const credentialsCurrent = async () => (!task.credentialsCurrent || await task.credentialsCurrent()) && await this.ports.secret(route.secretName) === secret;
    const approvedUrls = new Set<string>();
    const authorize = async (url: string): Promise<Refused | undefined> => {
      try {
        // A later part or fallback must never reopen a revoked grant mid-upload.
        if (!admitted() || [...approvedUrls].some(approved => !current(approved))) return refused;
        if (approvedUrls.has(url)) return;
        await this.ports.modelEgress(route, task, url);
        if (!admitted() || !await recording.current() || !admitted()) return refused;
        if (await awaitRequestBoundary(task.boundary, 'effect', { tool: 'transcribe_audio', signal: task.signal }) === 'stopped') {
          return { ...refused, reason: 'request-limit' };
        }
        if (!admitted() || !await recording.current() || !admitted()) return refused;
        await this.ports.audioEgress(upload(url), task);
      } catch { return refused; }
      if (!current(url) || !await credentialsCurrent() || !current(url)) return refused;
      approvedUrls.add(url);
    };
    if (!chatAudio) {
      const decline = await authorize(endpointUrl);
      if (decline) return decline;
    }
    let price: PinnedPrice | undefined;
    if (chatAudio) {
      try { price = this.ports.chatPrice?.(route); } catch { /* Pricing visibility cannot gate an approved upload. */ }
    }
    const operation: TranscriptionOperation = { operationId: 'transcription-' + randomUUID(), route };
    let partOperation = operation;
    const options = {
      model: route.model, secret, signal: task.signal, boundary: task.boundary, credentialsCurrent,
      formatRefusals: this.formatRefusalsFor(route),
      onSend: (seconds: number, part: TranscriptionPart, attempt?: number) => {
        const partId = part.total === 1 ? operation.operationId : `${operation.operationId}-part-${part.index + 1}`;
        partOperation = attempt
          ? { route, operationId: attempt === 1 ? partId : `${partId}-attempt-${attempt}`, audioSeconds: seconds, price }
          : part.total === 1 ? operation : { route, operationId: partId };
        try { this.ports.started?.(task, partOperation); } catch { /* Spend visibility cannot gate an approved upload. */ }
        if (part.index !== 0 || (attempt && attempt !== 1)) return;
        const duration = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(part.recordingSeconds);
        let message: string;
        if (chatAudio) {
          const rates = price?.display?.rates;
          const estimate = rates ? `Estimated rate per million tokens is ${formatUsd(rates.input)} input and ${formatUsd(rates.output)} output.`
            : `Price estimate unavailable (${duration} s).`;
          message = `Transcribing ${recording.name} (${recording.bytes.length} bytes) with ${route.model} (chat audio) on ${connection} at ${receiver}. ${estimate}`;
        } else {
          const price = !route.contract ? unodeTranscriptionCost(route.model, part.recordingSeconds) : undefined;
          const estimate = price ? `About ${formatUsd(price.nanoUsd)} at list (${duration} s).` : `Price estimate unavailable (${duration} s).`;
          const partCount = part.total > 1 ? ` in ${part.total} parts` : '';
          message = `Transcribing ${recording.name} (${recording.bytes.length} bytes) with ${route.model} on ${route.contract ? route.connectionId : 'Unode'} at ${receiver}${partCount}. ${estimate}`;
        }
        try { if (task.origin?.kind !== 'composer-dictation') this.ports.activity(task, message); } catch { /* Activity visibility cannot gate an approved upload. */ }
      },
      onPartSettled: (_part: TranscriptionPart, outcome: SentTranscriptionOutcome) => {
        try { this.ports.settled?.(partOperation, outcome); } catch { /* Spend visibility cannot change the upload outcome. */ }
      },
      fetch: this.ports.fetch,
    };
    const key = routeKey(route);
    const result = chatAudio
      ? await sendChatAudioTranscription(recording, { ...options, endpointBase: route.endpointBase, price, authorize, current,
        preferShape: () => this.chatShapes.get(key), rememberShape: shape => this.chatShapes.set(key, shape),
        uploadResponse: url => this.ports.uploadResponse?.(upload(url)) })
      : await sendUnodeTranscription(recording, { ...options, verifiedLimit: limit, contract: route.contract,
        current: () => current(endpointUrl), uploadResponse: () => this.ports.uploadResponse?.(upload(endpointUrl)) });
    if (result.state === 'refused' || result.state === 'unavailable') return result;
    const { operationId } = operation;
    const { transcript: _privateText, providerMessage: _providerMessage, ...outcome } = {
      transcript: undefined, providerMessage: undefined, ...result,
    };
    try {
      this.ports.receipt({ operationId, agentId: task.agentId, connectionId: route.connectionId, connectionRevision: route.revision,
        endpointBase: route.endpointBase, model: route.model, filename: audio.name, byteCount: audio.bytes.length,
        ...(task.origin?.kind === "composer-dictation" ? { requestId: task.origin.requestId } : { turnId: task.turnId, sha256: audio.sha256 }), outcome });
    } catch { /* History visibility does not change the upload outcome. */ }
    const providerConnection = 'status' in result && result.status !== undefined
      ? connection : undefined;
    return { ...result, ...(providerConnection ? { providerConnection } : {}),
      media: { operationId, filename: audio.name, byteCount: audio.bytes.length, model: route.model, receiver } };
  }
}

function liveChargeNotice(reason: string): string {
  return reason.includes('charge may be unknown') || reason.includes('charge may have occurred') ? reason : reason + ' A charge may have occurred.';
}
