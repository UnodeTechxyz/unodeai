import { gatewayErrorGuidance } from '../backend/gatewayErrorGuidance';
import { readBoundedText } from '../backend/cliRuntime';
import { reservePaidRequest, type RequestBoundary } from '../backend/requestBoundary';
import { NANO_PER_USD } from '../models/spend/Money';
import { priceUsage, type PinnedPrice } from '../models/spend/PriceResolver';
import { TRANSCRIPTION_MAX_BYTES, TRANSCRIPTION_PART_SECONDS } from './TranscriptionAudio';
import type { RecordingGroup } from './TranscriptionFormats';
import type { TranscriptionInput } from './TranscriptionInput';
import {
  boundedTranscriptionProviderMessage, readTranscriptionProviderReason, redactTranscriptionSecret,
  type TranscriptionHttpFailure,
} from './TranscriptionProviderReason';
import {
  finalizeTranscriptionPartOutcome, formatRefusalMessage, rememberedFormatRefusal, transcribeRecording,
  transcriptionClientError, transcriptionRequestId,
  TRANSCRIPTION_REPLY_LIMIT, type TranscriptionPart, type TranscriptionPartOutcome, type TranscriptionSendOptions,
  type UnodeTranscriptionUsage,
} from './UnodeTranscription';

export type ChatAudioShape = 'gemini-generate-content' | 'openai-chat-input-audio';

// Local request-size bound. Base64 adds a third to the audio size, leaving room under common 20 MB inline caps.
const CHAT_AUDIO_REQUEST_MAX_BYTES = 14_000_000;
const INSTRUCTION = 'Transcribe the attached recording verbatim, in the language spoken. Output only the transcript text: no summary, labels, timestamps or commentary. If there is no speech, output nothing.';
const OPENAI_INSTRUCTION = 'If you can hear the attached recording, reply with `TRANSCRIPT:` followed by the verbatim transcript in the language spoken, and nothing else. If you cannot access or hear any audio, reply with `NO_AUDIO:` followed by a short reason.';
const OPENAI_FORMAT: Readonly<Record<string, string>> = {
  'audio/wav': 'wav', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/webm': 'webm', 'audio/flac': 'flac',
};

type Refused = Extract<TranscriptionPartOutcome, { state: 'refused' }>;

interface Options extends TranscriptionSendOptions {
  endpointBase: string;
  boundary?: RequestBoundary;
  price?: PinnedPrice;
  preferShape(): ChatAudioShape | undefined;
  rememberShape(shape: ChatAudioShape): void;
  authorize(url: string): Promise<Refused | undefined>;
  current(url: string): boolean;
  credentialsCurrent(): Promise<boolean>;
  uploadResponse?(url: string): void;
}

function otherShape(shape: ChatAudioShape): ChatAudioShape {
  return shape === 'gemini-generate-content' ? 'openai-chat-input-audio' : 'gemini-generate-content';
}

function request(options: Options, shape: ChatAudioShape, bytes: Buffer, mime: string) {
  const data = bytes.toString('base64');
  if (shape === 'gemini-generate-content') {
    const origin = new URL(options.endpointBase).origin;
    return { url: origin + '/v1beta/models/' + encodeURIComponent(options.model) + ':generateContent',
      body: { contents: [{ role: 'user', parts: [{ text: INSTRUCTION }, { inline_data: { mime_type: mime, data } }] }] } };
  }
  return { url: options.endpointBase + '/chat/completions', body: {
    model: options.model, messages: [{ role: 'user', content: [
      { type: 'text', text: OPENAI_INSTRUCTION }, { type: 'input_audio', input_audio: { data, format: OPENAI_FORMAT[mime] } },
    ] }], stream: false,
  } };
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function first(value: unknown): Record<string, unknown> | undefined {
  return Array.isArray(value) ? object(value[0]) : undefined;
}

function textParts(value: unknown, typed: boolean): string {
  return Array.isArray(value) ? value.map(part => {
    const entry = object(part);
    return (!typed || entry?.type === 'text') && typeof entry?.text === 'string' ? entry.text : '';
  }).join('') : '';
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function chatAudioEnvelope(reply: string) {
  const trimmed = reply.trim();
  // The first closing fence must end the reply.
  const fence = /^((`|~)\2{2,})(?!\2)([^\r\n]*)\r?\n([\s\S]*?)\r?\n[ \t]*\1\2*[ \t]*(?=\r?\n|$)/.exec(trimmed);
  const wrapped = fence && fence[0].length === trimmed.length && (fence[2] === '~' || !fence[3].includes('`'));
  const body = wrapped ? fence[4].trimStart() : trimmed;
  const prefix = /^(\*{1,3}|_{1,3})?(TRANSCRIPT:|NO_AUDIO:)\1/i.exec(body);
  if (prefix) return { prefix: prefix[2].toUpperCase(), text: body.slice(prefix[0].length).trim() };
}

function parseReply(body: unknown, shape: ChatAudioShape, seconds: number, price?: PinnedPrice) {
  const data = object(body);
  const gemini = shape === 'gemini-generate-content';
  const message = gemini ? object(first(data?.candidates)?.content)?.parts : object(first(data?.choices)?.message)?.content;
  const text = !gemini && typeof message === 'string' ? message : textParts(message, !gemini);
  const counts = object(gemini ? data?.usageMetadata : data?.usage);
  const input = tokenCount(gemini ? counts?.promptTokenCount : counts?.prompt_tokens);
  const output = tokenCount(gemini ? counts?.candidatesTokenCount : counts?.completion_tokens);
  const cachedInput = tokenCount(gemini ? counts?.cachedContentTokenCount : object(counts?.prompt_tokens_details)?.cached_tokens);
  const tokens = input === undefined || output === undefined ? undefined : {
    input, output, ...(cachedInput === undefined ? {} : { cachedInput: Math.min(cachedInput, input) }),
  };
  const display = price && tokens && priceUsage(price, { ...tokens, basis: 'reported' }).displayCost;
  const usage: UnodeTranscriptionUsage = { seconds, ...(tokens ? { tokens } : {}),
    pricing: display && 'nanoUsd' in display ? { basis: display.basis, ...(display.sourceDate ? { date: display.sourceDate } : {}),
      estimatedUsdAtList: Number(display.nanoUsd) / Number(NANO_PER_USD) } : { basis: 'unavailable' } };
  return { transcript: { text, languages: [], segments: [] }, usage };
}

function isShapeRefusal(status: number, body: string): boolean {
  if (status === 404 || status === 405 || status === 501) return true;
  if (status !== 400) return false;
  let detail: unknown = body;
  try {
    const data = object(JSON.parse(body));
    const error = object(data?.error);
    detail = [error?.message, error?.param, data?.message, data?.detail, data?.error]
      .filter(entry => typeof entry === 'string').join(' ');
  } catch { /* Some connections respond with plain text. */ }
  return typeof detail === 'string'
    && !/\b(?:quota|rate[_ -]limit|unauthorized|authentication|api[_ -]key|timeout|timed out)\b/i.test(detail)
    && /\b(?:endpoint|input_audio|inline_data|contents|generateContent|chat\/completions)\b/i.test(detail);
}

export function sendChatAudioTranscription(input: TranscriptionInput, options: Options) {
  const initialShape = options.model.startsWith('gemini-') ? 'gemini-generate-content' : 'openai-chat-input-audio';
  return transcribeRecording(input, options, {
    recordingLimit: TRANSCRIPTION_MAX_BYTES, requestLimit: CHAT_AUDIO_REQUEST_MAX_BYTES,
    maxUploadSeconds: TRANSCRIPTION_PART_SECONDS,
  }, async (part, bytes, { mime }, seconds, group) => {
    const shape = options.preferShape() ?? initialShape;
    const first = await sendPart(input, options, part, bytes, mime, seconds, group, shape, 1);
    if (!first.shapeRefused) return first.outcome;
    const alternate = otherShape(shape);
    options.rememberShape(alternate);
    const fallback = await sendPart(input, options, part, bytes, mime, seconds, group, alternate, 2);
    if (fallback.outcome.state === 'refused') return first.outcome;
    if (fallback.shapeRefused && fallback.outcome.state === 'service-failed') {
      return { ...fallback.outcome,
        message: 'The connection refused both chat audio request shapes. Choose another audio model in Agent Builder → Media models or Settings → Providers → Defaults.' };
    }
    return fallback.outcome;
  });
}

/**
 * One attempt in one shape. Its outcome is finalized (the selected key removed) before the settled-part callback or
 * the caller sees it, for each attempt of a shape fallback separately.
 */
async function sendPart(
  input: TranscriptionInput, options: Options, part: TranscriptionPart, bytes: Buffer, mime: string, seconds: number,
  group: RecordingGroup, shape: ChatAudioShape, attempt: number,
): Promise<{ outcome: TranscriptionPartOutcome; shapeRefused?: true }> {
  const result = await sendAttempt(input, options, part, bytes, mime, seconds, group, shape, attempt);
  const outcome = finalizeTranscriptionPartOutcome(result.outcome, options.secret);
  if (result.sent && outcome.state !== 'refused') options.onPartSettled?.(part, outcome);
  return { outcome, ...(result.shapeRefused ? { shapeRefused: true as const } : {}) };
}

async function sendAttempt(
  input: TranscriptionInput, options: Options, part: TranscriptionPart, bytes: Buffer, mime: string, seconds: number,
  group: RecordingGroup, shape: ChatAudioShape, attempt: number,
): Promise<{ outcome: TranscriptionPartOutcome; shapeRefused?: true; sent?: boolean }> {
  const refused = (): Refused => options.signal.aborted
    ? { state: 'refused', mayHaveCost: false, reason: 'stopped' } : { state: 'refused', mayHaveCost: false };
  if (options.signal.aborted) return { outcome: refused() };
  const { url, body } = request(options, shape, bytes, mime);
  const declined = await options.authorize(url);
  if (declined) return { outcome: declined };
  const reservation = await reservePaidRequest(options.boundary, { tool: 'transcribe_audio', signal: options.signal });
  if (reservation.status !== 'reserved') return { outcome: { ...refused(), reason: reservation.status } };
  let sent = false;
  let requestId: string | undefined;
  let outcome: TranscriptionPartOutcome | undefined;
  try {
    if (!options.current(url) || !await options.credentialsCurrent() || !await input.current() || !options.current(url)) {
      return { outcome: refused() };
    }
    const cached = rememberedFormatRefusal(input, options, group);
    if (cached) return { outcome: cached };
    sent = true;
    options.onSend?.(seconds, part, attempt);
    const gemini = shape === 'gemini-generate-content';
    const query = gemini ? new URLSearchParams({ key: options.secret }).toString() : undefined;
    const encodedSecret = query?.slice('key='.length);
    const response = await (options.fetch ?? fetch)(query ? url + '?' + query : url, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/json', ...(gemini ? {} : { authorization: 'Bearer ' + options.secret }) },
      body: JSON.stringify(body), signal: options.signal,
    });
    try { options.uploadResponse?.(url); } catch { /* A notice cannot change the upload outcome. */ }
    requestId = transcriptionRequestId(response, options.secret);
    if (!response.ok) {
      const { body: errorBody, providerMessage } = await readTranscriptionProviderReason(response, options.secret, encodedSecret);
      requestId = transcriptionRequestId(response, options.secret, errorBody);
      const guidance = gatewayErrorGuidance(response.status, errorBody);
      const http = { requestId, status: response.status, ...(providerMessage ? { providerMessage } : {}), ...(guidance ? { gatewayGuidance: guidance } : {}) };
      if (response.status >= 400 && response.status < 500 && transcriptionClientError(errorBody, response.status) === 'format') {
        options.formatRefusals?.add(group);
        outcome = { ...http, state: 'format-refused', mayHaveCost: true, message: formatRefusalMessage(input, group, false) };
        return { outcome, sent };
      }
      outcome = { ...http, state: 'service-failed', mayHaveCost: true };
      return { outcome, sent, ...(isShapeRefusal(response.status, errorBody) ? { shapeRefused: true } : {}) };
    }
    const raw = await readBoundedText(response, TRANSCRIPTION_REPLY_LIMIT);
    const parsed = parseReply(raw.trim() ? JSON.parse(raw) : undefined, shape, seconds, options.price);
    if (gemini) parsed.transcript.text = redactTranscriptionSecret(parsed.transcript.text, options.secret, encodedSecret);
    const text = parsed.transcript.text;
    const envelope = gemini ? undefined : chatAudioEnvelope(text);
    const transcript = envelope?.text ?? text;
    const chatFailure = (chatReplyFailure: NonNullable<TranscriptionHttpFailure['chatReplyFailure']>, excerpt: string) => ({
      chatReplyFailure, status: response.status, providerMessage: boundedTranscriptionProviderMessage(excerpt, options.secret),
    });
    if (!options.current(url) || !await input.current() || !options.current(url)) {
      outcome = { state: 'withheld', mayHaveCost: true, requestId, usage: parsed.usage };
    } else if (!gemini && envelope?.prefix !== 'TRANSCRIPT:') {
      const failure = envelope?.prefix === 'NO_AUDIO:' ? chatFailure('no-audio', envelope.text) : chatFailure('unexpected-format', text);
      outcome = { state: 'service-failed', mayHaveCost: true, requestId, usage: parsed.usage, ...failure };
    } else if (!/[\p{L}\p{N}]/u.test(transcript)) {
      outcome = { state: 'service-failed', mayHaveCost: true, requestId, usage: parsed.usage,
        ...(gemini ? {} : chatFailure('no-transcript', transcript)),
        message: 'The chat model returned no transcript. Choose a recording with speech or choose another audio model in Agent Builder → Media models or Settings → Providers → Defaults.' };
    } else {
      parsed.transcript.text = transcript;
      outcome = { state: 'succeeded', mayHaveCost: true, requestId, ...parsed };
    }
    return { outcome, sent };
  } catch {
    // A transport exception can echo the authenticated Gemini URL. Expose only the outcome.
    outcome = sent ? { state: 'outcome-unknown', mayHaveCost: true, requestId } : refused();
    return { outcome, sent };
  } finally {
    if (!sent) reservation.release();
  }
}
