import type { VoiceDictation } from '../settings/AuthoritySettings';
import { BUILTIN_UNODE_ENDPOINT, UNODE_PROFILE_REVISION } from '../routes/BuiltinUnodeEndpoint';
import { LIVE_TRANSCRIPTION_MODEL } from './MediaCapabilityAuthority';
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

export interface LiveTranscriptionRoute {
  readonly connectionId: 'unode';
  readonly connectionLabel: string;
  readonly revision: number;
  readonly endpointBase: string;
  readonly model: typeof LIVE_TRANSCRIPTION_MODEL;
  readonly secretName: string;
  readonly method: 'realtime';
  readonly contractVersion: 1;
  readonly maxSeconds: 60;
  readonly pcmSampleRate: 24000;
}

/** Common operation identity for later accounting; batch callers keep their narrower route. */
export type TranscriptionOperationRoute = TranscriptionRoute | LiveTranscriptionRoute;

/** Optional existing catalog evidence only. The host must establish currentness against its scoped
 * metadata cache and current credential; the route resolver itself never discovers or pings. */
export interface LiveDictationCatalogHint {
  readonly connectionId: string;
  readonly revision: number;
  readonly endpointBase: string;
  readonly model: string;
  readonly current: boolean;
  readonly status: 'available' | 'not-listed' | 'not-allowed';
}

export function liveDictationCatalogRefusal(route: LiveTranscriptionRoute, hint?: LiveDictationCatalogHint):
  { reason: string; action: 'providers' } | undefined {
  if (!hint?.current || hint.connectionId !== route.connectionId || hint.revision !== route.revision
    || hint.endpointBase !== route.endpointBase || hint.model !== route.model || (hint.status !== 'not-listed' && hint.status !== 'not-allowed')) return undefined;
  return { reason: hint.status === 'not-allowed'
    ? 'Unode does not allow this key to use gpt-live-transcribe.'
    : 'gpt-live-transcribe is not listed by the configured Unode connection.', action: 'providers' };
}

export function resolveLiveDictationRoute(authority: MediaCapabilityAuthority | undefined, binding: VoiceDictation,
  memberOff = false, model: string = LIVE_TRANSCRIPTION_MODEL, hint?: LiveDictationCatalogHint): LiveTranscriptionRoute | undefined {
  if (binding !== 'unode-realtime' || memberOff || model !== LIVE_TRANSCRIPTION_MODEL) return undefined;
  const live = authority?.liveProfile('unode');
  if (!live || live.profile.id !== 'unode' || live.profile.revision !== UNODE_PROFILE_REVISION
    || live.endpointBase !== BUILTIN_UNODE_ENDPOINT.base || live.profile.apiKeySecretName !== 'UNODE_API_KEY') return undefined;
  const route: LiveTranscriptionRoute = { connectionId: 'unode', connectionLabel: live.profile.presentation.displayName,
    revision: live.profile.revision, endpointBase: live.endpointBase, model: LIVE_TRANSCRIPTION_MODEL,
    secretName: live.profile.apiKeySecretName, method: 'realtime', contractVersion: 1, maxSeconds: 60, pcmSampleRate: 24000 };
  return liveDictationCatalogRefusal(route, hint) ? undefined : route;
}

export function declaredTranscriptionRoute(authority: MediaCapabilityAuthority | undefined, model: MediaModel): TranscriptionRoute | undefined {
  const resolved = authority?.resolve(model.connectionId, model.modelId, 'transcription');
  return resolved?.source === 'user-declared' ? multipartRoute(resolved) : undefined;
}

export function transcriptionRouteForModel(authority: MediaCapabilityAuthority | undefined, model: MediaModel): TranscriptionRoute | undefined {
  if (model.modelId === LIVE_TRANSCRIPTION_MODEL) return undefined;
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
