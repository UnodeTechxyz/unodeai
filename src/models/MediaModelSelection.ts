export type MediaCapability = 'image-generation' | 'audio-transcription';
export type TranscriptionMethod = 'transcription-endpoint' | 'chat-audio';
export interface MediaModel {
  connectionId: string;
  modelId: string;
  method?: TranscriptionMethod;
}

export const TRANSCRIPTION_METHOD_LABELS: Record<TranscriptionMethod, string> = {
  'transcription-endpoint': 'transcription endpoint',
  'chat-audio': 'chat audio',
};
export type MediaSelection = 'inherit' | 'off' | MediaModel;
export interface AgentMediaModels {
  imageGeneration?: MediaSelection;
  transcription?: MediaSelection;
}

/**
 * v0.9.111 (design §5.1): the one durable encoding of a Codex member's native image generation choice. An internal
 * reserved binding in the existing selection slot: not an API model, not an endpoint, never a profile default, never
 * handed to an HTTP image transport and never a transcription choice. Only a Codex member applies it.
 */
export const CODEX_NATIVE_IMAGE_BINDING: Readonly<MediaModel> = Object.freeze({ connectionId: 'codex-cli', modelId: 'unode-codex-native-image-v1' });

/** Whether a selection is exactly the reserved Codex native image binding (both fields, nothing else). */
export function isCodexNativeImageBinding(value: unknown): boolean {
  const model = parseMediaModel(value);
  return !!model && model.method === undefined && model.connectionId === CODEX_NATIVE_IMAGE_BINDING.connectionId && model.modelId === CODEX_NATIVE_IMAGE_BINDING.modelId;
}

/** The in-memory image selection: the stored values, with the reserved binding decoded for a Codex member only. */
export type ResolvedImageSelection = 'inherit' | 'off' | MediaModel | { kind: 'codex-native'; version: 1 } | { kind: 'codex-native-not-applicable' };

export function resolveImageSelection(selection: MediaSelection | undefined, backend: string | undefined): ResolvedImageSelection | undefined {
  if (selection === undefined) return undefined;
  if (!isCodexNativeImageBinding(selection)) return selection;
  return backend === 'codex' ? { kind: 'codex-native', version: 1 } : { kind: 'codex-native-not-applicable' };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function parseMediaModel(value: unknown): MediaModel | undefined {
  const input = record(value);
  if (!input || Object.keys(input).some(key => key !== 'connectionId' && key !== 'modelId' && key !== 'method')) return undefined;
  const { connectionId, modelId, method } = input;
  if (method !== undefined && method !== 'transcription-endpoint' && method !== 'chat-audio') return undefined;
  if (typeof connectionId !== 'string' || !connectionId.trim() || connectionId !== connectionId.trim()
    || typeof modelId !== 'string' || !modelId.trim() || modelId !== modelId.trim()) return undefined;
  return { connectionId, modelId, ...(method === undefined ? {} : { method }) };
}

/** The two-field model binding read by both 0.9.111 and current versions. */
export function transcriptionModelBinding({ connectionId, modelId }: MediaModel): Omit<MediaModel, 'method'> {
  return { connectionId, modelId };
}

/** Chat audio metadata applies only to the exact saved model binding. */
export function restoreTranscriptionModel(model: MediaModel, chatAudio: unknown): MediaModel {
  const binding = parseMediaModel(chatAudio);
  return binding && binding.method === undefined
    && binding.connectionId === model.connectionId && binding.modelId === model.modelId
    ? { ...model, method: 'chat-audio' }
    : model;
}

export function parseAgentMediaModels(value: unknown): AgentMediaModels | undefined {
  const input = record(value);
  if (!input || Object.keys(input).some(key => key !== 'imageGeneration' && key !== 'transcription')) return undefined;
  const parsed: AgentMediaModels = {};
  for (const feature of ['imageGeneration', 'transcription'] as const) {
    const raw = input[feature];
    if (raw === undefined) continue;
    const selection = raw === 'inherit' || raw === 'off' ? raw : parseMediaModel(raw);
    if (!selection) return undefined;
    if (typeof selection === 'object') {
      if (feature === 'imageGeneration' && selection.method !== undefined) return undefined;
      // The reserved native image binding is never a transcription choice.
      if (feature === 'transcription' && isCodexNativeImageBinding({ connectionId: selection.connectionId, modelId: selection.modelId })) return undefined;
    }
    parsed[feature] = selection;
  }
  return parsed;
}

export function effectiveMediaModel(selection: MediaSelection | undefined, defaultModel: MediaModel | undefined): MediaModel | undefined {
  if (selection === 'off') return undefined;
  return selection === 'inherit' || selection === undefined ? defaultModel : selection;
}

export function readMediaEndpointTypes(value: unknown): MediaCapability[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return [...new Set(value.filter((entry): entry is MediaCapability =>
    entry === 'image-generation' || entry === 'audio-transcription'))];
}
