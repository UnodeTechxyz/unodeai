/*---------------------------------------------------------------------------------------------
 *  UnodeAi - verify one recording format against a declared transcription source (v0.9.111, slice C2b, design §5.3/§6)
 *
 *  The person can record a successful format from Providers → Media capabilities, chooses a short recording of their own and confirms; UnodeAi sends it once,
 *  through the same model and media consent gates as a member's transcription, to the contract's own endpoint. Only a
 *  transcript with text records the group, and only against the contract revision the sample was sent under: a
 *  changed contract or connection starts with no verified group. Nothing is retried.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'node:crypto';
import type { MediaCapabilityAuthority } from './MediaCapabilityAuthority';
import type { MediaEgressRequest } from './MediaEgress';
import { recordingGroupLabel, type RecordingGroup } from './TranscriptionFormats';
import { checkRecording, TranscriptionInputError } from './TranscriptionInput';
import type { TranscriptionRoute } from './TranscriptionHost';
import { sendUnodeTranscription } from './UnodeTranscription';
import { transcriptionProviderNotice } from './TranscriptionProviderReason';

/** A sample longer than this costs more than verification needs. */
export const FORMAT_SAMPLE_MAX_SECONDS = 120;

export interface FormatSample { name: string; bytes: Buffer }

export interface FormatVerificationPorts {
  /** The route of the declared model as it stands now (see declaredTranscriptionRoute). */
  route(): TranscriptionRoute | undefined;
  secret(name: string): Promise<string | undefined>;
  /** The live model and media egress grants for this route, as ordinary transcription checks them (Codex's audit of c219bece, F2). */
  egressCurrent(route: TranscriptionRoute): boolean;
  /** Each throws when the person declines; nothing is sent then. */
  modelEgress(route: TranscriptionRoute): Promise<void>;
  audioEgress(request: MediaEgressRequest): Promise<void>;
  uploadResponse?(request: MediaEgressRequest): void;
  formatRefusalsFor?(route: TranscriptionRoute): Set<RecordingGroup> | undefined;
  today(): string;
  fetch?: typeof globalThis.fetch;
}

export type FormatVerificationResult =
  | { state: 'recorded'; group: RecordingGroup; label: string }
  | { state: 'not-sent'; message: string }
  | { state: 'not-recorded'; message: string; mayHaveCost: boolean };

/** What one sample is, before anything is sent: its group and length, or why it cannot be a sample. */
export async function describeFormatSample(sample: FormatSample, route: TranscriptionRoute, signal?: AbortSignal):
  Promise<{ group: RecordingGroup; label: string; seconds: number } | { message: string }> {
  try {
    // The sample is one request: within the declared upload size and length, and never longer than two minutes.
    const maxSeconds = Math.min(FORMAT_SAMPLE_MAX_SECONDS, route.contract?.maxInputSeconds ?? FORMAT_SAMPLE_MAX_SECONDS);
    const checked = await checkRecording(sample.bytes, route.verifiedLimit, sample.name, signal, Number.POSITIVE_INFINITY);
    if (checked.seconds > maxSeconds) return { message: `Choose a sample of at most ${maxSeconds} seconds; this one is ${Math.round(checked.seconds)} seconds.` };
    return { group: checked.group, label: recordingGroupLabel(checked.group), seconds: checked.seconds };
  } catch (error) {
    if (!(error instanceof TranscriptionInputError)) throw error;
    return { message: error.code === 'audio-size-unsupported' ? 'This sample is larger than the connection’s declared upload limit.'
      : error.code === 'audio-damaged' ? 'This sample is damaged or incomplete. Choose a complete recording.'
        : error.code === 'audio-reader-unavailable' ? 'The recording reader in this installation could not run. Reload the window and retry.'
          : 'Choose a readable recording: WAV, MP3, AAC in M4A/MP4, Opus in WebM or Ogg, Vorbis in Ogg, or FLAC.' };
  }
}

export async function verifyTranscriptionFormat(
  authority: MediaCapabilityAuthority, sample: FormatSample, ports: FormatVerificationPorts, signal: AbortSignal,
): Promise<FormatVerificationResult> {
  const route = ports.route();
  if (!route?.contract || route.method === 'chat-audio') return { state: 'not-sent', message: 'This declaration is not available for sample verification through a multipart transcription endpoint.' };
  const described = await describeFormatSample(sample, route, signal);
  if ('message' in described) return { state: 'not-sent', message: described.message };
  const key = { connectionId: route.connectionId, modelId: route.model, operation: 'transcription' as const, contractRevision: route.contract.contractRevision };
  // The same declaration, connection revision and key name as when the sample was chosen; anything else stops here.
  const sameRoute = () => {
    const now = ports.route();
    return !signal.aborted && !!now?.contract && now.connectionId === route.connectionId && now.revision === route.revision
      && now.model === route.model && now.method !== 'chat-audio' && now.secretName === route.secretName && now.contract.url === route.contract!.url
      && now.contract.contractRevision === route.contract!.contractRevision;
  };
  // After both gates: the same route and both live grants, re-checked by the sender right before the upload (F2).
  const current = () => sameRoute() && ports.egressCurrent(route);
  const upload: MediaEgressRequest = { host: new URL(route.contract.url).host, provider: `${route.connectionId} (${route.model})`,
    kind: 'transcription', mediaClass: 'audio', byteCount: sample.bytes.length };
  const secret = await ports.secret(route.secretName);
  if (!secret?.trim()) return { state: 'not-sent', message: 'Set the API key on this connection’s card in Settings → Providers first.' };
  try {
    await ports.modelEgress(route);
    if (!sameRoute()) return { state: 'not-sent', message: 'The declaration changed; nothing was sent.' };
    await ports.audioEgress(upload);
  } catch {
    return { state: 'not-sent', message: 'The upload was not approved; nothing was sent.' };
  }
  if (!current()) return { state: 'not-sent', message: 'The declaration changed; nothing was sent.' };
  const sha256 = createHash('sha256').update(sample.bytes).digest('hex');
  const outcome = await sendUnodeTranscription({ name: sample.name, bytes: sample.bytes, sha256, current: async () => current() }, {
    model: route.model, verifiedLimit: route.verifiedLimit, secret, signal, current,
    contract: { url: route.contract.url, responseFormat: route.contract.responseFormat, maxInputSeconds: route.contract.maxInputSeconds },
    formatRefusals: ports.formatRefusalsFor?.(route), uploadResponse: () => ports.uploadResponse?.(upload), fetch: ports.fetch,
  });
  const withProviderReason = (message: string) => {
    const reason = 'status' in outcome ? transcriptionProviderNotice(route.connectionLabel ?? route.connectionId, outcome) : undefined;
    return reason ? `${message} ${reason.text}` : message;
  };
  if (outcome.state === 'format-refused') return { state: 'not-recorded', message: withProviderReason(outcome.message), mayHaveCost: outcome.mayHaveCost };
  if (outcome.state === 'refused') {
    if (outcome.reason === 'format') return { state: 'not-sent', message: outcome.message };
    return { state: 'not-sent', message: 'The upload permission or the declaration changed before sending; nothing was sent.' };
  }
  if (outcome.state !== 'succeeded') {
    const status = 'status' in outcome && outcome.status ? ` (HTTP ${outcome.status})` : '';
    return { state: 'not-recorded', mayHaveCost: 'mayHaveCost' in outcome && outcome.mayHaveCost,
      message: withProviderReason(`The connection did not return a transcript for this ${described.label} sample${status}; the format is not verified.`) };
  }
  if (!outcome.transcript.text.trim()) {
    return { state: 'not-recorded', mayHaveCost: true,
      message: `The connection returned no text for this ${described.label} sample. Choose a recording with speech; the format is not verified.` };
  }
  const recorded = await authority.recordVerifiedFormat(key, { group: described.group, verifiedOn: ports.today(), sampleSha256: sha256,
    ...(outcome.requestId ? { requestId: outcome.requestId } : {}) });
  if (!recorded) return { state: 'not-recorded', mayHaveCost: true, message: 'The declaration changed while the sample was sent; the format is not verified.' };
  return { state: 'recorded', group: described.group, label: described.label };
}
