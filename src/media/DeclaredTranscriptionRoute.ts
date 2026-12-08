/*---------------------------------------------------------------------------------------------
 *  UnodeAi - the transcription route of the selected connection and model.
 *
 *  The connection's own origin and key, the contract's endpoint, response format and per-request limits.
 *--------------------------------------------------------------------------------------------*/

import { mediaEndpointUrl } from '../image/ImageGenerationHost';
import type { MediaModel } from '../models/MediaModelSelection';
import type { MediaCapabilityAuthority } from './MediaCapabilityAuthority';
import { TRANSCRIPTION_MAX_BYTES } from './TranscriptionAudio';
import { UNODE_DEFAULT_BASE_URL } from '../backend/openAICompatBaseUrl';
import type { TranscriptionRoute } from './TranscriptionHost';

export function declaredTranscriptionRoute(authority: MediaCapabilityAuthority | undefined, model: MediaModel): TranscriptionRoute | undefined {
  const resolved = authority?.resolve(model.connectionId, model.modelId, 'transcription');
  return resolved?.source === 'user-declared' ? multipartRoute(resolved) : undefined;
}

export function transcriptionRouteForModel(authority: MediaCapabilityAuthority | undefined, model: MediaModel): TranscriptionRoute | undefined {
  if (model.method === 'chat-audio') {
    const live = authority?.liveProfile(model.connectionId);
    if (!live?.profile.apiKeySecretName) return undefined;
    return { connectionId: model.connectionId, connectionLabel: live.profile.presentation.displayName,
      revision: live.profile.revision, endpointBase: live.endpointBase, model: model.modelId,
      method: 'chat-audio', secretName: live.profile.apiKeySecretName, verifiedLimit: TRANSCRIPTION_MAX_BYTES };
  }
  const resolved = authority?.resolveForRequest(model.connectionId, model.modelId, 'transcription');
  if (!resolved) return undefined;
  const route = multipartRoute(resolved);
  if (route && resolved.source === 'standard' && route.connectionId === 'unode' && route.endpointBase === UNODE_DEFAULT_BASE_URL
    && (model.modelId === 'gpt-transcribe' || model.modelId === 'whisper-1')) {
    return { ...route, contract: undefined };
  }
  return route;
}

function multipartRoute(resolved: NonNullable<ReturnType<MediaCapabilityAuthority['resolve']>>): TranscriptionRoute | undefined {
  if (resolved.contract.apiStyle !== 'openai-multipart-transcription' || !resolved.profile.apiKeySecretName) return undefined;
  const { contract } = resolved;
  return {
    connectionId: resolved.connectionId, connectionLabel: resolved.profile.presentation.displayName,
    revision: resolved.profile.revision, endpointBase: resolved.endpointBase, model: resolved.modelId,
    secretName: resolved.profile.apiKeySecretName, verifiedLimit: Math.min(contract.maxInputBytes, TRANSCRIPTION_MAX_BYTES),
    contract: { url: mediaEndpointUrl(resolved.endpointBase, contract.relativeEndpoint), responseFormat: contract.responseFormat,
      maxInputSeconds: contract.maxInputSeconds, contractRevision: resolved.contractRevision,
      ...(resolved.source === 'standard' ? { wholeRecordingMaxSeconds: contract.maxInputSeconds } : {}) },
  };
}
