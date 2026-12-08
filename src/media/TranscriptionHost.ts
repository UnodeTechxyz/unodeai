import { randomUUID } from 'node:crypto';
import { awaitRequestBoundary, type RequestBoundary } from '../backend/requestBoundary';
import { hostToolRefusalDetail } from '../backend/toolSummary';
import { formatUsd } from '../models/spend/Money';
import type { PinnedPrice } from '../models/spend/PriceResolver';
import type { TranscriptionMethod } from '../models/MediaModelSelection';
import { sendChatAudioTranscription, type ChatAudioShape } from './ChatAudioTranscription';
import type { MediaEgressRequest } from './MediaEgress';
import { TRANSCRIPTION_DURATION_MESSAGE, TRANSCRIPTION_MAX_BYTES, TRANSCRIPTION_MAX_SECONDS } from './TranscriptionAudio';
import { TranscriptionInputError, type TranscriptionInput } from './TranscriptionInput';
import { sendUnodeTranscription, type TranscriptionOutcome, type TranscriptionPart, type TranscriptionPartOutcome } from './UnodeTranscription';
import { unodeTranscriptionCost } from './UnodeTranscriptionPricing';
import type { RecordingGroup } from './TranscriptionFormats';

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
  route(agentId: string): TranscriptionRoute | undefined;
  secret(name: string): Promise<string | undefined>;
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
  private readonly formatRefusals = new Map<string, Set<RecordingGroup>>();
  private readonly chatShapes = new Map<string, ChatAudioShape>();

  constructor(private readonly ports: Ports) {}

  formatRefusalsFor(route: TranscriptionRoute): Set<RecordingGroup> {
    const key = routeKey(route);
    const remembered = this.formatRefusals.get(key) ?? new Set<RecordingGroup>();
    this.formatRefusals.set(key, remembered);
    return remembered;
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
      message: hostToolRefusalDetail('Choose an audio model in Agent Builder → Media models or Settings → Providers → Media defaults. For a custom endpoint, check the connection’s Media capabilities in Settings → Providers.') };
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
      message: route.contract || chatAudio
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
