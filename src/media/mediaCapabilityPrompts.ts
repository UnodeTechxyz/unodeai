/*---------------------------------------------------------------------------------------------
 *  UnodeAi - Providers → Media capabilities (v0.9.111, slice C2c, design §5.3)
 *
 *  The one place a person declares what a custom connection's model can do for media. It lists the contracts that
 *  resolve now, declares an image generation or (slice C2b) an audio transcription model with its endpoint and limits,
 *  and removes a declaration. Every write goes through MediaCapabilityAuthority.declare/remove, which checks the live
 *  connection and the contract's shape. A declared contract is the person's statement; UnodeAi does not claim to have
 *  verified it. The person can record a successful sample under Verify a recording format…
 *--------------------------------------------------------------------------------------------*/

import {
  LIVE_TRANSCRIPTION_MODEL, isRelativeMediaEndpoint, MIN_TRANSCRIPTION_INPUT_BYTES, type ContractImageSize, type MediaCapabilityAuthority, type ResolvedMediaCapability,
} from './MediaCapabilityAuthority';
import { TRANSCRIPTION_MAX_BYTES } from './TranscriptionAudio';
import { describeFormatSample, type FormatSample, type FormatVerificationResult } from './TranscriptionFormatVerification';
import { isRecordingGroup, recordingGroupLabel } from './TranscriptionFormats';
import type { TranscriptionRoute } from './TranscriptionHost';
import type { ModelInfo } from '../models/ModelCatalog';
import type { MediaCapability, MediaModel, TranscriptionMethod } from '../models/MediaModelSelection';

export interface MediaCapabilityPromptUi {
  pick<T extends { label: string }>(items: T[], options: { title: string; placeHolder: string }): Promise<T | undefined>;
  pickMany<T extends { label: string; picked?: boolean }>(items: T[], options: { title: string; placeHolder: string }): Promise<T[] | undefined>;
  input(options: { title: string; prompt: string; value?: string; validate(value: string): string | undefined }): Promise<string | undefined>;
  notice(text: string): void;
  /** v0.9.111 (slice C2b): the person chooses one recording of their own as a format sample. */
  pickRecording?(title: string): Promise<FormatSample | undefined>;
  /** True only when the person chose Send sample. */
  confirm?(text: string): Promise<boolean>;
}

/** Discovery is optional. The entered model always belongs to the connection already chosen. */
export async function pickMediaModelId(input: {
  title: string; connectionName: string; capability: MediaCapability;
  knownModels: ReadonlyMap<string, string>; unodeChatAudioPreset?: boolean; defaultsOnly?: boolean; discover(): Promise<ModelInfo[]>; current(): boolean;
}, ui: Pick<MediaCapabilityPromptUi, 'pick' | 'input'>): Promise<Pick<MediaModel, 'modelId' | 'method'> | undefined> {
  const rows = await input.discover().catch(() => []);
  if (!input.current()) return undefined;
  const transcription = input.capability === 'audio-transcription';
  const allowed = (id: string) => !transcription || id !== LIVE_TRANSCRIPTION_MODEL;
  const chatPreset = transcription && input.unodeChatAudioPreset ? 'gemini-4-neon' : undefined;
  const models: Array<{ label: string; description?: string; modelId?: string; method?: TranscriptionMethod; kind?: -1 }> = [
    ...(input.defaultsOnly ? [] : [{ label: 'Enter model ID…' }]),
    ...(transcription ? [{ label: 'Transcription models', kind: -1 as const }] : []),
    ...[...input.knownModels].filter(([id]) => allowed(id)).map(([modelId, description]) => ({ label: modelId, description, modelId })),
    ...rows.filter(row => row.source === 'endpoint' && allowed(row.id) && !input.knownModels.has(row.id) && row.id !== chatPreset
      && (!input.defaultsOnly || (!transcription && row.supportedEndpointTypes?.includes(input.capability))))
      .map(row => ({ label: row.name ?? row.id, modelId: row.id,
        description: row.supportedEndpointTypes?.includes(input.capability) ? `${row.id} · Listed for this task` : row.id })),
  ];
  if (transcription) models.push({ label: 'Chat models that accept audio', kind: -1 });
  if (chatPreset) models.push({ label: chatPreset, modelId: chatPreset, method: 'chat-audio', description: 'Unode chat model that hears audio' });
  if (input.defaultsOnly && !models.some(row => row.modelId)) return undefined;
  const selected = await ui.pick(models, { title: input.title, placeHolder: input.defaultsOnly ? 'Choose an offered model' : 'Choose a model or enter its exact ID' });
  if (!selected || !input.current()) return undefined;
  if (selected.modelId && allowed(selected.modelId)) return { modelId: selected.modelId, ...(selected.method ? { method: selected.method } : {}) };
  if (input.defaultsOnly) return undefined;
  const entered = await ui.input({ title: input.title, prompt: `Enter the exact model ID on ${input.connectionName}`,
    validate: value => !value.trim() ? 'Enter a model ID.' : allowed(value.trim()) ? undefined : 'This model is for live dictation only.' });
  const modelId = entered?.trim();
  if (!modelId || !allowed(modelId) || !input.current()) return undefined;
  if (!transcription) return { modelId };
  const methods = [
    { label: 'Transcription endpoint', method: 'transcription-endpoint' as const, description: 'Speech-to-text models, e.g. Whisper' },
    { label: 'As audio input to a chat model', method: 'chat-audio' as const, description: 'Chat models that accept audio' },
  ];
  if (!/transcribe|whisper/i.test(modelId)) methods.reverse();
  const choice = await ui.pick(methods.map((entry, index) => ({ ...entry, ...(index === 0 ? { description: `Default · ${entry.description}` } : {}) })),
    { title: input.title, placeHolder: 'How should UnodeAi send the recording? Not sure? Keep Default.' });
  return choice && input.current() ? { modelId, ...(choice.method === 'chat-audio' ? { method: choice.method } : {}) } : undefined;
}

/** v0.9.111 (slice C2b): the host side of Verify a recording format… for one declared transcription model. */
export interface TranscriptionFormatVerifier {
  route(modelId: string): TranscriptionRoute | undefined;
  verify(modelId: string, sample: FormatSample): Promise<FormatVerificationResult>;
}

const SIZES: readonly ContractImageSize[] = ['1024x1024', '1536x1024', '1024x1536'];

export function describeMediaCapability(entry: ResolvedMediaCapability): string {
  const what = entry.operation === 'imageGeneration' ? 'Image generation' : 'Audio transcription';
  const source = entry.source === 'built-in' ? 'built in' : 'declared by you, not verified by UnodeAi';
  const shape = entry.contract.apiStyle === 'openai-image-json'
    ? `${entry.contract.relativeEndpoint} · sizes ${entry.contract.sizes.join(', ')} (default ${entry.contract.defaultSize})`
    : `${entry.contract.relativeEndpoint} · up to ${entry.contract.maxInputBytes} bytes and ${entry.contract.maxInputSeconds} s per request · `
      + verifiedFormatsText(entry);
  return `${what} · ${entry.modelId} · ${shape} · ${source}`;
}

function verifiedFormatsText(entry: ResolvedMediaCapability): string {
  const groups = entry.verifiedFormats.map(format => format.group).filter(isRecordingGroup);
  return groups.length ? `verified formats: ${groups.map(recordingGroupLabel).join(', ')}` : 'no recording format verified yet';
}

/** The whole flow for one connection; resolves when the person is done or cancels. */
export async function manageMediaCapabilities(
  authority: MediaCapabilityAuthority, connectionId: string, connectionName: string, ui: MediaCapabilityPromptUi,
  changed: () => void, verifier?: TranscriptionFormatVerifier,
): Promise<void> {
  const title = `${connectionName} · Media capabilities`;
  const entries = authority.list(connectionId);
  type Item = { label: string; description?: string; action: 'declare' | 'declare-transcription' | 'entry'; entry?: ResolvedMediaCapability };
  const items: Item[] = [
    ...entries.map((entry): Item => ({ label: describeMediaCapability(entry), action: 'entry', entry })),
    { label: 'Declare an image generation model…', description: 'An OpenAI-compatible JSON images endpoint on this connection', action: 'declare' },
    { label: 'Declare an audio transcription model…', description: 'An OpenAI-compatible multipart transcriptions endpoint on this connection', action: 'declare-transcription' },
  ];
  const chosen = await ui.pick(items, { title, placeHolder: 'Choose a media contract to change or declare' });
  if (!chosen) return;
  if (chosen.action === 'entry') {
    const entry = chosen.entry!;
    if (entry.source === 'built-in') { ui.notice(`${entry.modelId} is built in for this connection and cannot be changed here.`); return; }
    const transcription = entry.operation === 'transcription';
    const action = await ui.pick([
      ...(transcription && verifier && ui.pickRecording && ui.confirm ? [{ label: 'Verify a recording format…', description: 'Multipart transcription endpoint only', action: 'verify' as const }] : []),
      { label: 'Edit this declaration…', action: 'edit' as const },
      { label: 'Remove this declaration', action: 'remove' as const },
    ], { title, placeHolder: describeMediaCapability(entry) });
    if (!action) return;
    if (action.action === 'remove') {
      if (await authority.remove({ connectionId, modelId: entry.modelId, operation: entry.operation })) {
        changed();
        ui.notice(`Removed the media declaration for ${entry.modelId} on ${connectionName}. That selection now uses the standard request format.`);
      }
      return;
    }
    if (action.action === 'verify') { await verifyRecordingFormat(entry, connectionName, ui, changed, verifier!); return; }
    if (transcription) await declareTranscriptionModel(authority, connectionId, connectionName, ui, changed, entry);
    else await declareImageModel(authority, connectionId, connectionName, ui, changed, entry);
    return;
  }
  if (chosen.action === 'declare-transcription') await declareTranscriptionModel(authority, connectionId, connectionName, ui, changed);
  else await declareImageModel(authority, connectionId, connectionName, ui, changed);
}

const validModelId = (value: string) => (!value.trim() || value !== value.trim() || value.length > 200 || /\s/.test(value) ? 'Enter the model id without spaces.' : undefined);
const declineNotice = (code: string, modelId: string, connectionName: string) => (code === 'media-model-built-in'
  ? `${modelId} is built in for this connection; nothing was declared.`
  : code === 'media-connection-unavailable' ? `${connectionName} is not available for media now; nothing was declared.`
    : 'That declaration is not valid; nothing was declared.');

function wholeNumber(value: string, min: number, max: number): number | undefined {
  if (!/^\d{1,10}$/.test(value.replace(/[,_]/g, ''))) return undefined;
  const n = Number(value.replace(/[,_]/g, ''));
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : undefined;
}

async function declareTranscriptionModel(
  authority: MediaCapabilityAuthority, connectionId: string, connectionName: string, ui: MediaCapabilityPromptUi,
  changed: () => void, prior?: ResolvedMediaCapability,
): Promise<void> {
  const title = `${connectionName} · Declare an audio transcription model`;
  const priorContract = prior?.contract.apiStyle === 'openai-multipart-transcription' ? prior.contract : undefined;
  const modelId = prior?.modelId ?? await ui.input({ title, prompt: 'The model id this connection uses for audio transcription, exactly as its API expects it.',
    validate: validModelId });
  if (!modelId) return;
  const relativeEndpoint = await ui.input({ title, prompt: 'The transcriptions endpoint, relative to this connection’s endpoint (for example /audio/transcriptions).',
    value: priorContract?.relativeEndpoint ?? '/audio/transcriptions',
    validate: value => (isRelativeMediaEndpoint(value) ? undefined : 'Enter a path that starts with / on this connection, such as /audio/transcriptions. Another host cannot be named here.') });
  if (!relativeEndpoint) return;
  const bytesText = await ui.input({ title, prompt: 'The largest upload this endpoint accepts in one request, in bytes. UnodeAi sends at most 25,000,000.',
    value: String(priorContract?.maxInputBytes ?? TRANSCRIPTION_MAX_BYTES),
    validate: value => (wholeNumber(value, MIN_TRANSCRIPTION_INPUT_BYTES, 2_000_000_000) === undefined
      ? `Enter a whole number of bytes from ${MIN_TRANSCRIPTION_INPUT_BYTES.toLocaleString('en-US')} to 2,000,000,000.` : undefined) });
  if (!bytesText) return;
  const secondsText = await ui.input({ title, prompt: 'The longest audio this endpoint accepts in one request, in seconds. UnodeAi sends longer recordings in parts within this length and the upload size.',
    value: String(priorContract?.maxInputSeconds ?? 1_500),
    validate: value => (wholeNumber(value, 1, 86_400) === undefined ? 'Enter a whole number of seconds from 1 to 86,400.' : undefined) });
  if (!secondsText) return;
  const formats = [
    { label: 'json', description: 'A JSON object with the transcript text', value: 'json' as const },
    { label: 'verbose_json', description: 'JSON with the text, language and timed segments', value: 'verbose_json' as const },
    { label: 'text', description: 'The transcript as plain text', value: 'text' as const },
  ];
  const priorFormat = priorContract?.responseFormat;
  const format = await ui.pick(priorFormat ? [...formats.filter(item => item.value === priorFormat), ...formats.filter(item => item.value !== priorFormat)] : formats,
    { title, placeHolder: 'The response format to ask this endpoint for' });
  if (!format) return;
  const contract = { apiStyle: 'openai-multipart-transcription', relativeEndpoint, maxInputBytes: wholeNumber(bytesText, MIN_TRANSCRIPTION_INPUT_BYTES, 2_000_000_000),
    maxInputSeconds: wholeNumber(secondsText, 1, 86_400), responseFormat: format.value };
  let declared: ResolvedMediaCapability;
  try {
    declared = await authority.declare({ connectionId, modelId, operation: 'transcription', contract });
  } catch (error) {
    ui.notice(declineNotice(error instanceof Error ? error.message : '', modelId, connectionName));
    return;
  }
  changed();
  ui.notice(`Declared ${modelId} for audio transcription on ${connectionName}. It is your declaration, not verified by UnodeAi. `
    + (declared.verifiedFormats.length ? `Its verified formats are kept: ${verifiedFormatsText(declared)}. `
      : 'To record a successful sample, choose Verify a recording format… on this declaration. ')
    + 'Choose it in Agent Builder → Media models or as the transcription default. Its price is unknown, so no cost is estimated.');
}

async function verifyRecordingFormat(
  entry: ResolvedMediaCapability, connectionName: string, ui: MediaCapabilityPromptUi, changed: () => void, verifier: TranscriptionFormatVerifier,
): Promise<void> {
  const title = `${connectionName} · Verify a recording format for ${entry.modelId}`;
  const route = verifier.route(entry.modelId);
  if (!route?.contract) { ui.notice(`${entry.modelId} is not available for transcription on ${connectionName} now.`); return; }
  const sample = await ui.pickRecording!(title);
  if (!sample) return;
  const described = await describeFormatSample(sample, route);
  if ('message' in described) { ui.notice(described.message); return; }
  const host = new URL(route.contract.url).host;
  if (!await ui.confirm!(`Send ${sample.name} (${described.label}, ${Math.round(described.seconds)} s, ${sample.bytes.length.toLocaleString('en-US')} bytes) once to `
    + `${host} for ${entry.modelId} using its multipart transcription endpoint? A transcript verifies ${described.label} for this declaration. `
    + 'The connection may charge for this request; UnodeAi does not know its price.')) return;
  const result = await verifier.verify(entry.modelId, sample);
  if (result.state === 'recorded') {
    changed();
    ui.notice(`${entry.modelId} on ${connectionName} returned a transcript for the ${result.label} sample. Verified for the multipart transcription endpoint.`);
    return;
  }
  ui.notice(result.state === 'not-recorded' && result.mayHaveCost ? `${result.message} The request may have been charged.` : result.message);
}

async function declareImageModel(
  authority: MediaCapabilityAuthority, connectionId: string, connectionName: string, ui: MediaCapabilityPromptUi,
  changed: () => void, prior?: ResolvedMediaCapability,
): Promise<void> {
  const title = `${connectionName} · Declare an image generation model`;
  const priorImage = prior?.contract.apiStyle === 'openai-image-json' ? prior.contract : undefined;
  const modelId = prior?.modelId ?? await ui.input({ title, prompt: 'The model id this connection uses for image generation, exactly as its API expects it.',
    validate: validModelId });
  if (!modelId) return;
  const relativeEndpoint = await ui.input({ title, prompt: 'The images endpoint, relative to this connection’s endpoint (for example /images/generations).',
    value: priorImage?.relativeEndpoint ?? '/images/generations',
    validate: value => (isRelativeMediaEndpoint(value) ? undefined : 'Enter a path that starts with / on this connection, such as /images/generations. Another host cannot be named here.') });
  if (!relativeEndpoint) return;
  const sizes = await ui.pickMany(SIZES.map(size => ({ label: size, picked: priorImage ? priorImage.sizes.includes(size) : size === '1024x1024' })),
    { title, placeHolder: 'Known image sizes to show as hints' });
  if (!sizes?.length) return;
  const defaultSize = sizes.length === 1 ? sizes[0] : await ui.pick(sizes.map(size => ({ label: size.label })), { title, placeHolder: 'The size to use when none is asked for' });
  if (!defaultSize) return;
  try {
    await authority.declare({ connectionId, modelId, operation: 'imageGeneration',
      contract: { apiStyle: 'openai-image-json', relativeEndpoint, sizes: sizes.map(size => size.label), defaultSize: defaultSize.label } });
  } catch (error) {
    ui.notice(declineNotice(error instanceof Error ? error.message : '', modelId, connectionName));
    return;
  }
  changed();
  ui.notice(`Declared ${modelId} for image generation on ${connectionName}. It is your declaration, not verified by UnodeAi; `
    + 'choose it in Agent Builder → Media models or as the image default. Its price is unknown, so no cost is estimated.');
}
