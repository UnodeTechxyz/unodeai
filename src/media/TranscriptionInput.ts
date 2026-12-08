import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  inspectTranscriptionAudio, TRANSCRIPTION_MAX_BYTES, TRANSCRIPTION_MAX_SECONDS, type TranscriptionAudio,
} from './TranscriptionAudio';
import { extname } from 'node:path';
import type { ContainerAudio } from './ContainerAudio';
import { ContainerAudioHostError, inspectContainerRecording } from './ContainerAudioHost';
import { containerGroup, looksLikeAudioContainer, type RecordingGroup } from './TranscriptionFormats';

export class TranscriptionInputError extends Error {
  constructor(readonly code: 'upload-limit-unverified' | 'audio-format-unsupported' | 'audio-size-unsupported'
    | 'audio-duration-unsupported' | 'audio-source-changed' | 'audio-damaged' | 'audio-reader-unavailable', readonly byteLimit?: number) {
    super(code);
  }
}

export interface TranscriptionInput {
  readonly name: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  /** Rechecks the same physical binding after authority or egress waits. */
  current(): Promise<boolean>;
}

export function checkedAudio(bytes: Buffer, verifiedLimit: number | undefined): TranscriptionAudio {
  if (verifiedLimit === undefined || !Number.isSafeInteger(verifiedLimit) || verifiedLimit < 12) throw new TranscriptionInputError('upload-limit-unverified');
  const byteLimit = Math.min(TRANSCRIPTION_MAX_BYTES, verifiedLimit);
  if (bytes.length > byteLimit) throw new TranscriptionInputError('audio-size-unsupported', byteLimit);
  const audio = inspectTranscriptionAudio(bytes);
  if (!audio) throw new TranscriptionInputError('audio-format-unsupported');
  if (audio.seconds > TRANSCRIPTION_MAX_SECONDS) throw new TranscriptionInputError('audio-duration-unsupported');
  return audio;
}

/** v0.9.111 (design §6): a checked recording and its group, from its bytes. */
export type CheckedRecording =
  | { kind: 'frames'; group: RecordingGroup; seconds: number; audio: TranscriptionAudio }
  | { kind: 'container'; group: RecordingGroup; seconds: number; audio: ContainerAudio };

/**
 * The bytes are a recording this release can transcribe: WAV or MP3 frames (an .mpga/.mpeg name marks the MP3 alias
 * group), or one of the container groups, read in the container worker. Size and the 25-minute limit apply to all.
 */
export async function checkRecording(bytes: Buffer, verifiedLimit: number | undefined, name: string, signal?: AbortSignal,
  /** v0.9.111 (slice C2b): the longest whole recording: Unode's 25 minutes, or none (Infinity) for a declared source, whose limits are per part. */
  maxSeconds = TRANSCRIPTION_MAX_SECONDS): Promise<CheckedRecording> {
  if (verifiedLimit === undefined || !Number.isSafeInteger(verifiedLimit) || verifiedLimit < 12) throw new TranscriptionInputError('upload-limit-unverified');
  const byteLimit = Math.min(TRANSCRIPTION_MAX_BYTES, verifiedLimit);
  if (bytes.length > byteLimit) throw new TranscriptionInputError('audio-size-unsupported', byteLimit);
  const frames = inspectTranscriptionAudio(bytes);
  if (frames) {
    if (frames.seconds > maxSeconds) throw new TranscriptionInputError('audio-duration-unsupported');
    const group: RecordingGroup = frames.format === 'mp3' && /^\.(?:mpga|mpeg|mpa)$/i.test(extname(name)) ? 'mpga' : frames.format;
    return { kind: 'frames', group, seconds: frames.seconds, audio: frames };
  }
  if (!looksLikeAudioContainer(bytes)) throw new TranscriptionInputError('audio-format-unsupported');
  let container: ContainerAudio | undefined;
  try { container = await inspectContainerRecording(bytes, signal ? { signal } : {}); } catch (error) {
    const code = error instanceof ContainerAudioHostError ? error.code : 'worker-failed';
    if (code === 'cancelled') throw new TranscriptionInputError('audio-source-changed');
    if (code === 'unsupported-codec' || code === 'no-audio-track') throw new TranscriptionInputError('audio-format-unsupported');
    // Only what the parser found is damage; a worker that could not run is not a statement about the recording.
    if (code === 'damaged' || code === 'coverage-gap' || code === 'part-too-large' || code === 'encrypted') throw new TranscriptionInputError('audio-damaged');
    // Codex's audit of bfdd6d87, N1: the reader did not run (missing, crashed or stalled). That is not the recording.
    throw new TranscriptionInputError('audio-reader-unavailable');
  }
  if (!container) throw new TranscriptionInputError('audio-format-unsupported');
  if (container.seconds > maxSeconds) throw new TranscriptionInputError('audio-duration-unsupported');
  return { kind: 'container', group: containerGroup(container), seconds: container.seconds, audio: container };
}

function sameFile(before: BigIntStats, after: BigIntStats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size
    && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

/** The caller supplies a physical path from the existing Read boundary and a verified limit for the exact adapter. */
export async function captureAudioFile(physical: string, verifiedLimit: number | undefined,
  stillAllowed: () => boolean, sourceName: string,
  /** v0.9.111 (slice C2b): the chosen route's whole-recording limit: Unode's 1,500 s, or Infinity for a declared source. */
  maxSeconds: number): Promise<TranscriptionInput> {
  if (verifiedLimit === undefined || !Number.isSafeInteger(verifiedLimit) || verifiedLimit < 12) throw new TranscriptionInputError('upload-limit-unverified');
  const byteLimit = Math.min(TRANSCRIPTION_MAX_BYTES, verifiedLimit);
  const name = basename(sourceName);
  if (!stillAllowed()) throw new TranscriptionInputError('audio-source-changed');
  const file = await open(physical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    .catch(() => { throw new TranscriptionInputError('audio-source-changed'); });
  try {
    const initial = await file.stat({ bigint: true });
    if (!initial.isFile()) throw new TranscriptionInputError('audio-format-unsupported');
    if (initial.size > BigInt(byteLimit)) throw new TranscriptionInputError('audio-size-unsupported', byteLimit);
    const current = async () => {
      if (!stillAllowed()) return false;
      try {
        const binding = await stat(physical, { bigint: true });
        return sameFile(initial, binding) && stillAllowed();
      } catch { return false; }
    };
    if (!await current()) throw new TranscriptionInputError('audio-source-changed');
    const bytes = Buffer.alloc(Number(initial.size));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length || !await current()) throw new TranscriptionInputError('audio-source-changed');
    await checkRecording(bytes, byteLimit, name, undefined, maxSeconds);
    return { name, bytes, sha256: createHash('sha256').update(bytes).digest('hex'), current };
  } catch (error) {
    if (error instanceof TranscriptionInputError) throw error;
    throw new TranscriptionInputError('audio-source-changed');
  } finally {
    await file.close();
  }
}

/** Own a checked recording from the capture adapter, with a caller-owned lifetime. */
export async function captureAudioMemory(source: Buffer, verifiedLimit: number, maxSeconds: number,
  stillAllowed: () => boolean, signal: AbortSignal): Promise<TranscriptionInput & { dispose(): void }> {
  let disposed = false;
  const current = async () => !signal.aborted && stillAllowed() && !disposed;
  if (!await current()) throw new TranscriptionInputError('audio-source-changed');
  if (!Number.isSafeInteger(verifiedLimit) || verifiedLimit < 12) throw new TranscriptionInputError('upload-limit-unverified');
  if (source.length > Math.min(verifiedLimit, TRANSCRIPTION_MAX_BYTES)) throw new TranscriptionInputError('audio-size-unsupported', verifiedLimit);
  const bytes = Buffer.from(source);
  const dispose = () => { disposed = true; bytes.fill(0); };
  try {
    const name = 'dictation.wav';
    if (inspectTranscriptionAudio(bytes)?.format !== 'wav') throw new TranscriptionInputError('audio-format-unsupported');
    await checkRecording(bytes, verifiedLimit, name, signal, maxSeconds);
    if (!await current()) throw new TranscriptionInputError('audio-source-changed');
    return { name, bytes, sha256: createHash('sha256').update(bytes).digest('hex'), current, dispose };
  } catch (error) { dispose(); throw error; }
}
