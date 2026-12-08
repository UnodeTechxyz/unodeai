/*---------------------------------------------------------------------------------------------
 *  UnodeAi - recording groups and which ones a transcription source has accepted (v0.9.111, slice D, design §6)
 *
 *  A recording is identified from its bytes (never its name or MIME) as one group: PCM WAV, MP3 (also in a .mpga
 *  file), AAC in MP4/M4A, Opus in WebM or Ogg, Vorbis in Ogg, or FLAC. The shipped acceptance record is informational.
 *--------------------------------------------------------------------------------------------*/

import type { ContainerAudio, ContainerAudioFormat, ContainerAudioCodec } from './ContainerAudio';

export type RecordingGroup = 'wav' | 'mp3' | 'mpga' | 'mp4-aac' | 'webm-opus' | 'ogg-opus' | 'ogg-vorbis' | 'flac' | Exclude<`${ContainerAudioFormat}-${ContainerAudioCodec}`, 'flac-flac'>;

const LABELS: Partial<Record<RecordingGroup, string>> = {
  wav: 'WAV', mp3: 'MP3', mpga: 'MP3 in a .mpga file', 'mp4-aac': 'AAC in M4A/MP4', 'webm-opus': 'Opus in WebM',
  'ogg-opus': 'Opus in Ogg', 'ogg-vorbis': 'Vorbis in Ogg', flac: 'FLAC',
};
export const recordingGroupLabel = (group: RecordingGroup): string => LABELS[group] ?? group;
export const isRecordingGroup = (value: string): value is RecordingGroup => Object.hasOwn(LABELS, value)
  || /^(?:mp4|webm|ogg|flac)-(?:aac|opus|vorbis|flac)$/.test(value);

/** Tracking identity for every pair the bounded container reader recognizes. */
export function containerGroup(audio: Pick<ContainerAudio, 'format' | 'codec'>): RecordingGroup {
  return audio.format === 'flac' && audio.codec === 'flac' ? 'flac' : (`${audio.format}-${audio.codec}` as RecordingGroup);
}

/**
 * Whether bytes begin like one of the containers the worker reads (MP4 `ftyp`, EBML, Ogg, FLAC). Only these go to the
 * worker; anything else (an Office ZIP, a PDF) is never sent there.
 */
export function looksLikeAudioContainer(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  const ascii = (at: number, text: string) => text.split('').every((char, index) => bytes[at + index] === char.charCodeAt(0));
  return ascii(4, 'ftyp') || (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) || ascii(0, 'OggS') || ascii(0, 'fLaC');
}
