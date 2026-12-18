import { gatewayErrorGuidance, gatewayRequestId } from '../backend/gatewayErrorGuidance';
import { extname } from 'node:path';
import { readBoundedText } from '../backend/cliRuntime';
import { UNODE_DEFAULT_BASE_URL } from '../backend/openAICompatBaseUrl';
import { hostToolRefusalDetail, type HostToolRefusalDetail } from '../backend/toolSummary';
import { checkedAudio, checkRecording, TranscriptionInputError, type CheckedRecording, type TranscriptionInput } from './TranscriptionInput';
import { splitTranscriptionAudio, TRANSCRIPTION_DURATION_MESSAGE, TRANSCRIPTION_MAX_BYTES, TRANSCRIPTION_PART_SECONDS, type TranscriptionAudioPart } from './TranscriptionAudio';
import { splitContainerRecording } from './ContainerAudioHost';
import { recordingGroupLabel, type RecordingGroup } from './TranscriptionFormats';
import { NANO_PER_USD } from '../models/spend/Money';
import { reservePaidRequest, type RequestBoundary } from '../backend/requestBoundary';
import { unodeTranscriptionCost } from './UnodeTranscriptionPricing';
import {
  readTranscriptionProviderReason, redactSelectedSecret, selectedSecretForms, type TranscriptionHttpFailure,
} from './TranscriptionProviderReason';

export type UnodeTranscriptionModel = 'gpt-transcribe' | 'whisper-1';
export interface UnodeTranscriptionUsage {
  seconds?: number;
  tokens?: { input: number; output: number; cachedInput?: number };
  pricing: { basis: 'unavailable' } | { basis: string; date?: string; estimatedUsdAtList: number };
}

interface Transcript {
  text: string;
  languages: string[];
  segments: Array<{ start: number; end: number; text: string }>;
}

export type TranscriptionPartOutcome =
  | { state: 'refused'; mayHaveCost: false; reason?: 'request-limit' | 'stopped' }
  | { state: 'refused'; mayHaveCost: false; reason: 'format'; message: string }
  | (TranscriptionHttpFailure & { state: 'format-refused'; mayHaveCost: true; status: number; message: string })
  | (TranscriptionHttpFailure & { state: 'duration-limit'; mayHaveCost: false; status: 400 })
  | (TranscriptionHttpFailure & { state: 'outcome-unknown'; mayHaveCost: true })
  | (TranscriptionHttpFailure & { state: 'service-failed'; mayHaveCost: true; message?: string; usage?: UnodeTranscriptionUsage })
  | { state: 'succeeded'; mayHaveCost: true; requestId?: string; usage: UnodeTranscriptionUsage; transcript: Transcript }
  | { state: 'withheld'; mayHaveCost: true; requestId?: string; usage: UnodeTranscriptionUsage };

export type TranscriptionPart = Pick<TranscriptionAudioPart, 'startSeconds' | 'endSeconds'> & {
  index: number;
  total: number;
  recordingSeconds: number;
};
type PartReceipt = Pick<TranscriptionPart, 'startSeconds' | 'endSeconds'> & {
  state: TranscriptionPartOutcome['state'];
  mayHaveCost: boolean;
  requestId?: string;
  status?: number;
  usage?: UnodeTranscriptionUsage;
};
type CompletedPart = Extract<TranscriptionPartOutcome, { state: 'succeeded' }>;
export type TranscriptionOutcome = Exclude<TranscriptionPartOutcome, CompletedPart>
  | (CompletedPart & { parts?: PartReceipt[] })
  | (TranscriptionHttpFailure & { state: 'incomplete'; mayHaveCost: boolean; message: string; missing: { startSeconds: number; endSeconds: number }; parts: PartReceipt[] })
  | { state: 'unavailable'; message: HostToolRefusalDetail };

// Local response-size bound shared by both transcription senders.
export const TRANSCRIPTION_REPLY_LIMIT = 2_000_000;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function seconds(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : undefined;
}

/**
 * v0.9.111 (slice C2b): `priced` is true only on the built-in Unode route, whose list price is known; a declared
 * source's reply carries no price estimate, whatever model id it names.
 */
export function parseUnodeTranscription(body: unknown, model: string, priced = true):
  { transcript: Transcript; usage: UnodeTranscriptionUsage } | undefined {
  const data = object(body);
  if (typeof data?.text !== 'string') return undefined;
  const rawUsage = object(data.usage);
  const duration = (rawUsage?.type === 'duration' ? seconds(rawUsage.seconds) : undefined)
    ?? (model === 'whisper-1' ? seconds(data.duration) : undefined);
  const price = priced && (model === 'gpt-transcribe' || model === 'whisper-1') ? unodeTranscriptionCost(model, duration) : undefined;
  const languages = (Array.isArray(data.languages) ? data.languages.map(language => object(language)?.code) : [data.language])
    .filter((code): code is string => typeof code === 'string' && /^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/.test(code));
  const segments = (Array.isArray(data.segments) ? data.segments : []).flatMap(raw => {
    const segment = object(raw);
    const start = seconds(segment?.start);
    const end = seconds(segment?.end);
    return start !== undefined && end !== undefined && end >= start && typeof segment?.text === 'string'
      ? [{ start, end, text: segment.text }] : [];
  });
  return {
    transcript: { text: data.text, languages, segments },
    usage: {
      ...(duration === undefined ? {} : { seconds: duration }),
      pricing: price
        ? { basis: price.sourceName, date: price.sourceDate, estimatedUsdAtList: Number(price.nanoUsd) / Number(NANO_PER_USD) }
        : { basis: 'unavailable' },
    },
  };
}

/**
 * v0.9.114: every sender passes each attempt's outcome through this before anything else sees it (the settled-part
 * callback, part receipts, the joined transcript, the dictation draft). A provider can reflect the selected key in a
 * successful reply or a request ID: the key's literal forms are removed from transcript and segment text, a language
 * code containing one is dropped, and a request ID or provider message containing one is dropped.
 */
export function finalizeTranscriptionPartOutcome<T extends TranscriptionPartOutcome>(outcome: T, secret: string): T {
  const forms = selectedSecretForms(secret);
  if (!forms.length) return outcome;
  const holds = (value: string) => forms.some(form => value.includes(form));
  const next: Record<string, unknown> = { ...outcome };
  if (typeof next.requestId !== 'string' || holds(next.requestId)) delete next.requestId;
  if (typeof next.providerMessage === 'string' && holds(next.providerMessage)) delete next.providerMessage;
  if (outcome.state === 'succeeded') {
    const { text, languages, segments } = outcome.transcript;
    next.transcript = {
      text: redactSelectedSecret(text, forms),
      languages: languages.filter(language => !holds(language)),
      segments: segments.map(segment => ({ ...segment, text: redactSelectedSecret(segment.text, forms) })),
    };
  }
  return next as T;
}

export interface TranscriptionSendOptions {
  model: string; secret: string; signal: AbortSignal;
  onSend?(seconds: number, part: TranscriptionPart, attempt?: number): void;
  onPartSettled?(part: TranscriptionPart, outcome: Exclude<TranscriptionPartOutcome, { state: 'refused' }>): void;
  formatRefusals?: Set<RecordingGroup>;
  fetch?: typeof fetch;
}

interface SendOptions extends TranscriptionSendOptions {
  verifiedLimit?: number;
  /**
   * The selected multipart route's URL (on its own origin), response format and limits. Absent for the built-in Unode route.
   */
  contract?: { url: string; responseFormat: 'text' | 'json' | 'verbose_json'; maxInputSeconds: number; wholeRecordingMaxSeconds?: number };
  current(): boolean;
  boundary?: RequestBoundary;
  credentialsCurrent?(): Promise<boolean>;
  uploadResponse?(): void;
  /** Tests only: the container part window (TRANSCRIPTION_PART_SECONDS in use). */
  containerPartSeconds?: number;
}

/** Called after Read, model egress and the audio egress gate, with the exact checked input. */
export async function sendUnodeTranscription(input: TranscriptionInput, options: SendOptions): Promise<TranscriptionOutcome> {
  // Declared limits apply per request. Standard and built-in routes also bound the whole recording's duration.
  return transcribeRecording(input, options, {
    recordingLimit: options.contract ? TRANSCRIPTION_MAX_BYTES : options.verifiedLimit,
    recordingSeconds: options.contract ? options.contract.wholeRecordingMaxSeconds ?? Number.POSITIVE_INFINITY : undefined,
    requestLimit: options.verifiedLimit,
    partSeconds: options.containerPartSeconds ?? (options.contract ? Math.min(TRANSCRIPTION_PART_SECONDS, options.contract.maxInputSeconds) : undefined),
    // A declared source's request length bounds each whole upload, preroll and packet rounding included (F3).
    maxUploadSeconds: options.contract?.maxInputSeconds,
  }, async (part, bytes, upload, seconds, group) => {
    const result = finalizeTranscriptionPartOutcome(await sendPart(input, options, part, bytes, upload, seconds, group), options.secret);
    if (result.state !== 'refused') options.onPartSettled?.(part, result);
    return result;
  });
}

export async function transcribeRecording(
  input: TranscriptionInput, options: Pick<TranscriptionSendOptions, 'signal' | 'formatRefusals' | 'secret'>,
  limits: { recordingLimit?: number; recordingSeconds?: number; requestLimit?: number; partSeconds?: number; maxUploadSeconds?: number },
  send: (part: TranscriptionPart, bytes: Buffer, upload: { mime: string; extension: string },
    seconds: number, group: RecordingGroup) => Promise<TranscriptionPartOutcome>,
): Promise<TranscriptionOutcome> {
  if (options.signal.aborted) return { state: 'refused', mayHaveCost: false, reason: 'stopped' };
  let recording: CheckedRecording;
  try {
    recording = await checkRecording(input.bytes, limits.recordingLimit, input.name, options.signal, limits.recordingSeconds);
  } catch (error) {
    if (!(error instanceof TranscriptionInputError)) throw error;
    return { state: 'unavailable', message: error.code === 'audio-damaged'
      ? hostToolRefusalDetail('This recording is damaged or incomplete, so a complete transcript cannot be made. Export it again and retry.')
      : error.code === 'audio-reader-unavailable'
        ? hostToolRefusalDetail('The recording reader in this installation could not run, so nothing was uploaded. Reload the window and retry; if it persists, reinstall UnodeAi.')
      : hostToolRefusalDetail('Choose a readable recording: WAV, MP3, AAC in M4A/MP4, Opus in WebM or Ogg, Vorbis in Ogg, or FLAC.') };
  }
  // MP3 aliases produce the same upload format and share a refusal.
  const group = recording.group === 'mpga' ? 'mp3' : recording.group;
  const cached = rememberedFormatRefusal(input, options, group);
  if (cached) return cached;
  const prepared = await prepareRecordingParts(input.bytes, recording, limits.requestLimit, options.signal,
    limits.partSeconds, limits.maxUploadSeconds);
  if (!prepared) {
    return { state: 'unavailable', message: hostToolRefusalDetail('This recording cannot be split safely for transcription. Export it as PCM WAV or MP3 and try again.') };
  }

  const receipts: PartReceipt[] = [];
  const completed: Array<{ result: CompletedPart; startSeconds: number; leadingSeconds: number }> = [];
  for (const [index, { bytes, startSeconds, endSeconds, seconds, leadingSeconds = 0 }] of prepared.entries()) {
    const part = { index, total: prepared.length, startSeconds, endSeconds, recordingSeconds: recording.seconds };
    const result = await send(part, bytes, uploadOf(recording), seconds, group);
    if (prepared.length === 1) return result;
    const { state, mayHaveCost } = result;
    const http = {
      ...('requestId' in result && result.requestId ? { requestId: result.requestId } : {}),
      ...('status' in result && result.status !== undefined ? { status: result.status } : {}),
    };
    receipts.push({ startSeconds, endSeconds, state, mayHaveCost,
      ...http,
      ...('usage' in result ? { usage: result.usage } : {}) });
    if (result.state !== 'succeeded') {
      const missing = { startSeconds, endSeconds: prepared[prepared.length - 1].endSeconds };
      const range = `${audioTime(missing.startSeconds)}–${audioTime(missing.endSeconds)}`;
      return { state: 'incomplete', mayHaveCost: receipts.some(receipt => receipt.mayHaveCost), missing, parts: receipts,
        ...http, ...('gatewayGuidance' in result && result.gatewayGuidance ? { gatewayGuidance: result.gatewayGuidance } : {}), ...('providerMessage' in result && result.providerMessage ? { providerMessage: result.providerMessage } : {}),
        ...('chatReplyFailure' in result && result.chatReplyFailure ? { chatReplyFailure: result.chatReplyFailure } : {}),
        message: `Transcription is incomplete. Missing audio from ${range}. ${partFailureMessage(result)}` };
    }
    completed.push({ result, startSeconds, leadingSeconds });
  }

  return {
    state: 'succeeded', mayHaveCost: true, parts: receipts,
    usage: joinedUsage(completed.map(({ result }) => result.usage)),
    transcript: {
      // Each part is already finalized; joining can still bring a key's pieces together, so the joined text is too.
      text: redactSelectedSecret(completed.map(({ result }) => result.transcript.text.trim()).filter(Boolean).join('\n'),
        selectedSecretForms(options.secret)),
      languages: [...new Set(completed.flatMap(({ result }) => result.transcript.languages))],
      segments: completed.flatMap(({ result, startSeconds, leadingSeconds }) => result.transcript.segments.map(segment => ({
        ...segment,
        start: startSeconds + Math.max(0, segment.start - leadingSeconds),
        end: startSeconds + Math.max(0, segment.end - leadingSeconds),
      }))),
    },
  };
}

export function formatRefusalMessage(input: TranscriptionInput, group: RecordingGroup, cached: boolean): string {
  const file = JSON.stringify(input.name) + ' (' + recordingGroupLabel(group) + ')';
  const reason = cached
    ? 'The connection already refused this format during this session. No further upload was made for '
    : 'The connection refused the recording format for ';
  return reason + file + '. Convert the recording to WAV or MP3, or choose another connection.';
}

export function rememberedFormatRefusal(input: TranscriptionInput, options: Pick<TranscriptionSendOptions, 'formatRefusals'>, group: RecordingGroup): TranscriptionPartOutcome | undefined {
  if (options.formatRefusals?.has(group)) {
    return { state: 'refused', mayHaveCost: false, reason: 'format', message: formatRefusalMessage(input, group, true) };
  }
}

function partFailureMessage(result: Exclude<TranscriptionPartOutcome, CompletedPart>): string {
  switch (result.state) {
    case 'format-refused': return result.message;
    case 'duration-limit': return TRANSCRIPTION_DURATION_MESSAGE;
    case 'outcome-unknown': return 'The gateway did not confirm the result and may have charged for that part. Automatic retry was skipped.';
    case 'service-failed': return result.message ?? 'The gateway could not transcribe that part.';
    case 'withheld': return 'The task’s access changed before that part could be returned.';
    case 'refused':
      if (result.reason === 'format') return result.message;
      if (result.reason === 'request-limit') return 'The request limit stopped the upload.';
      if (result.reason === 'stopped') return 'The task stopped before this part was uploaded.';
      return 'The task no longer authorises this upload.';
  }
}

/** v0.9.111: how a part goes up: its MIME type and the file extension its name ends in. */
function uploadOf(recording: CheckedRecording): { mime: string; extension: string } {
  if (recording.kind === 'container') return recording.audio.upload;
  return recording.audio.format === 'mp3' ? { mime: 'audio/mpeg', extension: '.mp3' } : { mime: 'audio/wav', extension: '.wav' };
}

/**
 * v0.9.111: a container recording is split in the worker at packet boundaries (same container and codec), each part
 * within the source's byte limit, with a short preroll whose transcript times are not the part's core.
 */
async function prepareRecordingParts(bytes: Buffer, recording: CheckedRecording, limit: number | undefined, signal: AbortSignal,
  partSeconds = TRANSCRIPTION_PART_SECONDS, maxUploadSeconds?: number) {
  if (recording.kind === 'frames') return prepareParts(bytes, recording.audio, limit, partSeconds);
  try {
    const parts = await splitContainerRecording(bytes, { partSeconds, prerollSeconds: 0.3,
      maxPartBytes: Math.min(TRANSCRIPTION_MAX_BYTES, limit ?? 0), ...(maxUploadSeconds !== undefined ? { maxUploadSeconds } : {}) }, { signal });
    if (!parts.length) return undefined;
    if (parts.length === 1 && parts[0].bytes === bytes) return [{ ...parts[0], seconds: recording.seconds }];
    return parts.map(part => ({ bytes: part.bytes, startSeconds: part.startSeconds, endSeconds: part.endSeconds,
      leadingSeconds: part.leadingSeconds, seconds: part.endSeconds - part.startSeconds + part.leadingSeconds }));
  } catch { return undefined; }
}

/**
 * WAV/MP3 parts of at most `partSeconds`. v0.9.111 (slice C2b): when a part still exceeds the per-request byte limit (a
 * declared source with a small upload limit), the part length is halved until every part fits, down to one second.
 */
function prepareParts(bytes: Buffer, audio: ReturnType<typeof checkedAudio>, limit: number | undefined, partSeconds: number) {
  for (let seconds = partSeconds; seconds >= 1; seconds = Math.floor(seconds / 2)) {
    const parts = splitTranscriptionAudio(bytes, audio, seconds);
    if (!parts?.length) return undefined;
    if (parts[0].bytes === bytes && bytes.length <= (limit ?? 0)) return [{ ...parts[0], seconds: audio.seconds }];
    if (parts[0].bytes === bytes) continue;
    try {
      return parts.map(part => ({ ...part, seconds: checkedAudio(part.bytes, limit).seconds }));
    } catch (error) {
      if (!(error instanceof TranscriptionInputError)) throw error;
      if (error.code !== 'audio-size-unsupported') return undefined;
    }
  }
  return undefined;
}

function audioTime(seconds: number): string {
  const ms = Math.round(seconds * 1_000);
  const second = String(Math.floor(ms / 1_000) % 60).padStart(2, '0');
  const fraction = ms % 1_000 ? `.${String(ms % 1_000).padStart(3, '0')}` : '';
  return `${Math.floor(ms / 60_000)}:${second}${fraction}`;
}

function joinedUsage(items: UnodeTranscriptionUsage[]): UnodeTranscriptionUsage {
  const durations = items.flatMap(item => item.seconds === undefined ? [] : [item.seconds]);
  const prices = items.flatMap(item => 'estimatedUsdAtList' in item.pricing ? [item.pricing] : []);
  const tokenReports = items.flatMap(item => item.tokens ? [item.tokens] : []);
  return {
    ...(tokenReports.length === items.length ? { tokens: {
      input: tokenReports.reduce((sum, tokens) => sum + tokens.input, 0),
      output: tokenReports.reduce((sum, tokens) => sum + tokens.output, 0),
      ...(tokenReports.some(tokens => tokens.cachedInput !== undefined)
        ? { cachedInput: tokenReports.reduce((sum, tokens) => sum + (tokens.cachedInput ?? 0), 0) } : {}),
    } } : {}),
    ...(durations.length === items.length ? { seconds: durations.reduce((sum, seconds) => sum + seconds, 0) } : {}),
    pricing: prices.length === items.length ? {
      ...prices[0],
      estimatedUsdAtList: prices.reduce((sum, price) => sum + Math.round(price.estimatedUsdAtList * Number(NANO_PER_USD)), 0)
        / Number(NANO_PER_USD),
    } : { basis: 'unavailable' },
  };
}

// Only an explicit format rejection teaches the session. Other 4xx replies stay opaque and do not block later uploads.
export function transcriptionClientError(body: string, status: number): 'duration' | 'format' | undefined {
  let error: Record<string, unknown> | undefined;
  let message = body;
  try {
    const data = object(JSON.parse(body));
    error = object(data?.error) ?? data;
    message = typeof error?.message === 'string' ? error.message : typeof data?.error === 'string' ? data.error : '';
  } catch { /* A custom connection may send a plain-text error. */ }
  if (status === 400 && error?.code === 'invalid_value' && /\baudio duration\b[^\r\n]*\blonger than 1500 seconds\b/i.test(message)) {
    return 'duration';
  }
  if (status === 415
    || (typeof error?.code === 'string' && /^(?:unsupported|invalid)_(?:(?:audio|file)_)?(?:format|codec|container)$/.test(error.code))
    || /\b(?:unsupported|invalid|unrecognized) (?:audio |file |recording )(?:format|codec|container)\b/i.test(message)
    || /\b(?:audio|file|recording) (?:format|codec|container)\b[^\r\n.]*\bnot supported\b/i.test(message)) {
    return 'format';
  }
}

export function transcriptionRequestId(response: Response, secret = '', detail = ''): string | undefined {
  return gatewayRequestId(response.headers, detail, secret);
}

async function sendPart(
  input: TranscriptionInput, options: SendOptions, part: TranscriptionPart, bytes: Buffer, upload: { mime: string; extension: string }, seconds: number, group: RecordingGroup,
): Promise<TranscriptionPartOutcome> {
  const refused = (): TranscriptionPartOutcome => options.signal.aborted
    ? { state: 'refused', mayHaveCost: false, reason: 'stopped' } : { state: 'refused', mayHaveCost: false };
  if (options.signal.aborted) return refused();
  if (!options.current() || !await input.current() || options.signal.aborted || !options.current()) return refused();
  const form = new FormData();
  const { extension } = upload;
  const filename = extname(input.name).toLowerCase() === extension ? input.name : input.name + extension;
  form.append('file', new Blob([Uint8Array.from(bytes)], { type: upload.mime }), filename);
  form.append('model', options.model);
  const responseFormat = options.contract?.responseFormat ?? (options.model === 'whisper-1' ? 'verbose_json' : 'json');
  form.append('response_format', responseFormat);
  const reservation = await reservePaidRequest(options.boundary, { tool: 'transcribe_audio', signal: options.signal });
  if (reservation.status !== 'reserved') return { state: 'refused', mayHaveCost: false, reason: reservation.status };
  let sending = false;
  let requestId: string | undefined;
  try {
    if (!options.current() || options.signal.aborted || (options.credentialsCurrent && !await options.credentialsCurrent())
      || (options.boundary && !await input.current()) || options.signal.aborted || !options.current()) return refused();
    const cached = rememberedFormatRefusal(input, options, group);
    if (cached) return cached;
    sending = true;
    options.onSend?.(seconds, part);
    const response = await (options.fetch ?? fetch)(options.contract?.url ?? UNODE_DEFAULT_BASE_URL + '/audio/transcriptions', {
      method: 'POST', redirect: 'manual', headers: { authorization: 'Bearer ' + options.secret },
      body: form, signal: options.signal,
    });
    // A provider response confirms the upload reached the endpoint, including an HTTP refusal.
    try { options.uploadResponse?.(); } catch { /* A notice cannot change the upload outcome. */ }
    requestId = transcriptionRequestId(response, options.secret);
    if (!response.ok) {
      const { body, providerMessage } = await readTranscriptionProviderReason(response, options.secret);
      requestId = transcriptionRequestId(response, options.secret, body);
      const guidance = gatewayErrorGuidance(response.status, body);
      const reason = { ...(providerMessage ? { providerMessage } : {}), ...(guidance ? { gatewayGuidance: guidance } : {}) };
      if (response.status >= 400 && response.status < 500) {
        const refusal = transcriptionClientError(body, response.status);
        if (refusal === 'duration') return { state: 'duration-limit', mayHaveCost: false, requestId, status: 400, ...reason };
        if (refusal === 'format') {
          options.formatRefusals?.add(group);
          return { state: 'format-refused', mayHaveCost: true, requestId, status: response.status, ...reason,
            message: formatRefusalMessage(input, group, false) };
        }
      }
      return { state: 'service-failed', mayHaveCost: true, requestId, status: response.status, ...reason };
    }
    // A source declared with the plain text response format returns the transcript as the body itself.
    const raw = await readBoundedText(response, TRANSCRIPTION_REPLY_LIMIT);
    const body: unknown = responseFormat === 'text' ? { text: raw } : JSON.parse(raw);
    const parsed = parseUnodeTranscription(body, options.model, !options.contract);
    if (!parsed) return { state: 'service-failed', mayHaveCost: true, requestId, status: response.status };
    if (options.signal.aborted || !options.current() || !await input.current() || !options.current()) {
      return { state: 'withheld', mayHaveCost: true, requestId, usage: parsed.usage };
    }
    return { state: 'succeeded', mayHaveCost: true, requestId, ...parsed };
  } catch {
    return sending ? { state: 'outcome-unknown', mayHaveCost: true, requestId } : refused();
  } finally {
    if (!sending) reservation.release();
  }
}
