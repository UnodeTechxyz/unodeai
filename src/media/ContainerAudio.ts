/*---------------------------------------------------------------------------------------------
 *  UnodeAi - recordings in MP4/M4A, WebM, Ogg and FLAC containers (v0.9.111, slice D, design §6)
 *
 *  Reads the captured bytes only (never a path or URL) with Mediabunny's parser, chooses one audio track, and splits it
 *  into independent parts of the same container and codec at encoded-packet boundaries. Payloads are copied, never
 *  re-encoded; no encoder, WebCodecs or network source is used. A video track is never uploaded, and nothing claims the
 *  pictures were seen.
 *
 *  Each part carries the source interval it covers (its core), the preroll before it that a decoder needs, its packet
 *  range and a hash of the payloads it carries. The parts' cores together cover the whole chosen track with no hole;
 *  otherwise there is no split at all. MP3 (including .mpga files) keeps the existing frame splitter.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'node:crypto';
import type { BufferTarget, EncodedPacket, Input, InputAudioTrack } from 'mediabunny' with { 'resolution-mode': 'import' };

/** Mediabunny ships as ECMAScript modules only; it is loaded once, on first use. */
type Mediabunny = typeof import('mediabunny', { with: { 'resolution-mode': 'import' } });
let loaded: Promise<Mediabunny> | undefined;
const mediabunny = (): Promise<Mediabunny> => (loaded ??= import('mediabunny'));

export type ContainerAudioFormat = 'mp4' | 'webm' | 'ogg' | 'flac';
export type ContainerAudioCodec = 'aac' | 'opus' | 'vorbis' | 'flac';

/** The typical groups the design names; another parser/muxer-supported pairing is not refused for not being listed. */
export const TYPICAL_CONTAINER_GROUPS: ReadonlyArray<{ format: ContainerAudioFormat; codec: ContainerAudioCodec; extensions: readonly string[] }> = [
  { format: 'mp4', codec: 'aac', extensions: ['.m4a', '.mp4'] },
  { format: 'webm', codec: 'opus', extensions: ['.webm'] },
  { format: 'ogg', codec: 'opus', extensions: ['.ogg', '.oga', '.opus'] },
  { format: 'ogg', codec: 'vorbis', extensions: ['.ogg', '.oga'] },
  { format: 'flac', codec: 'flac', extensions: ['.flac'] },
];

const UPLOAD: Record<ContainerAudioFormat, { mime: string; extension: string }> = {
  mp4: { mime: 'audio/mp4', extension: '.m4a' },
  webm: { mime: 'audio/webm', extension: '.webm' },
  ogg: { mime: 'audio/ogg', extension: '.ogg' },
  flac: { mime: 'audio/flac', extension: '.flac' },
};

export interface ContainerAudio {
  format: ContainerAudioFormat;
  codec: ContainerAudioCodec;
  seconds: number;
  sampleRate: number;
  channels: number;
  /** Which audio track was chosen, and why. */
  track: { index: number; count: number; language?: string; reason: 'default' | 'first' };
  /** Video tracks present (never uploaded). */
  videoTracks: number;
  upload: { mime: string; extension: string };
}

export interface ContainerAudioPart {
  bytes: Buffer;
  /** The source interval this part's transcript stands for (its core). */
  startSeconds: number;
  endSeconds: number;
  /** Audio before the core, in the part, that a decoder needs; transcript times inside it are not the core. */
  leadingSeconds: number;
  packets: { first: number; last: number };
  /** SHA-256 of the concatenated packet payloads the part carries, preroll included. */
  payloadSha256: string;
}

export class ContainerAudioError extends Error {
  constructor(readonly code: 'not-a-container' | 'no-audio-track' | 'unsupported-codec' | 'encrypted' | 'damaged' | 'coverage-gap' | 'part-too-large') {
    super(code);
  }
}

const FORMAT_OF: Record<string, ContainerAudioFormat | undefined> = { MP4: 'mp4', MOV: 'mp4', WebM: 'webm', Matroska: 'webm', Ogg: 'ogg', FLAC: 'flac' };
const CODECS = new Set<ContainerAudioCodec>(['aac', 'opus', 'vorbis', 'flac']);

async function chosenTrack(input: Input): Promise<{ track: InputAudioTrack; info: ContainerAudio['track'] }> {
  const tracks = await input.getAudioTracks();
  if (tracks.length === 0) throw new ContainerAudioError('no-audio-track');
  // Codex's audit of 8f3c4ea8, F3: the track the container marks default, else the first in its order. (Mediabunny's
  // "primary" ranks by bitrate and pairing, which is not this rule.)
  const dispositions = await Promise.all(tracks.map(track => track.getDisposition()));
  const marked = dispositions.findIndex(disposition => disposition.default);
  const index = marked >= 0 ? marked : 0;
  const track = tracks[index];
  const language = track.languageCode && track.languageCode !== 'und' ? track.languageCode : undefined;
  return { track, info: { index, count: tracks.length, ...(language ? { language } : {}), reason: marked >= 0 ? 'default' : 'first' } };
}

/**
 * Ogg (Codex's audit of 8f3c4ea8, F2): the stream is complete only when its pages run to the last byte and the last
 * page carries the end-of-stream flag. A cut file ends inside a page or before that page.
 */
export function oggEndsCleanly(bytes: Buffer): boolean {
  let offset = 0; let lastEndOfStream = false;
  while (offset < bytes.length) {
    if (offset + 27 > bytes.length || bytes.toString('latin1', offset, offset + 4) !== 'OggS') return false;
    const segments = bytes[offset + 26];
    if (offset + 27 + segments > bytes.length) return false;
    let body = 0;
    for (let index = 0; index < segments; index++) body += bytes[offset + 27 + index];
    const end = offset + 27 + segments + body;
    if (end > bytes.length) return false;
    lastEndOfStream = (bytes[offset + 5] & 0x04) !== 0;
    offset = end;
  }
  return lastEndOfStream;
}

const CRC16_TABLE = (() => {
  const table = new Uint16Array(256);
  for (let byte = 0; byte < 256; byte++) {
    let crc = byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff;
    table[byte] = crc;
  }
  return table;
})();

/**
 * FLAC (Codex's audit of 9d087c22, F2-R): a frame is whole when its CRC-16 footer checks: CRC-16 (polynomial 0x8005,
 * initial 0) over the whole frame, footer included, is zero. A cut terminal frame fails it.
 */
export function flacFrameIsWhole(frame: Uint8Array): boolean {
  if (frame.byteLength < 6 || frame[0] !== 0xff || (frame[1] & 0xfe) !== 0xf8) return false;
  let crc = 0;
  for (const byte of frame) crc = ((crc << 8) ^ CRC16_TABLE[((crc >> 8) ^ byte) & 0xff]) & 0xffff;
  return crc === 0;
}

function ebmlVint(bytes: Buffer, offset: number, keepMarker: boolean): { value: number; length: number; unknown: boolean } | undefined {
  if (offset >= bytes.length) return undefined;
  const first = bytes[offset];
  let length = 1;
  while (length <= 8 && !(first & (0x80 >> (length - 1)))) length++;
  if (length > 8 || offset + length > bytes.length) return undefined;
  let value = keepMarker ? first : first & (0xff >> length);
  let allOnes = (first & (0xff >> length)) === (0xff >> length);
  for (let index = 1; index < length; index++) { value = value * 256 + bytes[offset + index]; allOnes &&= bytes[offset + index] === 0xff; }
  return { value, length, unknown: !keepMarker && allOnes };
}

/**
 * WebM/Matroska (F2): no element may run past the end of the file. The Segment and a Cluster may have an unknown size
 * (a live recording); their children are walked instead. Bounded: one pass over the bytes.
 */
export function ebmlEndsCleanly(bytes: Buffer): boolean {
  const SEGMENT = 0x18538067; const CLUSTER = 0x1f43b675;
  let offset = 0;
  while (offset < bytes.length) {
    const id = ebmlVint(bytes, offset, true); if (!id) return false;
    const size = ebmlVint(bytes, offset + id.length, false); if (!size) return false;
    const body = offset + id.length + size.length;
    if (id.value === SEGMENT || id.value === CLUSTER) {
      if (!size.unknown && body + size.value > bytes.length) return false;
      offset = body;
      continue;
    }
    if (size.unknown || body + size.value > bytes.length) return false;
    offset = body + size.value;
  }
  return offset === bytes.length;
}

/** Any parser failure after the container is recognised is a damaged recording, never an untyped error. */
async function open(bytes: Buffer): ReturnType<typeof openContainer> {
  try { return await openContainer(bytes); } catch (error) {
    throw error instanceof ContainerAudioError ? error : new ContainerAudioError('damaged');
  }
}

async function openContainer(bytes: Buffer) {
  const { Input, BufferSource, ALL_FORMATS } = await mediabunny();
  const input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS });
  let formatName: string;
  try { formatName = (await input.getFormat()).name; } catch { throw new ContainerAudioError('not-a-container'); }
  const format = FORMAT_OF[formatName];
  if (!format) throw new ContainerAudioError('not-a-container');
  const { track, info } = await chosenTrack(input);
  const codec = track.codec as ContainerAudioCodec | null;
  if (!codec || !CODECS.has(codec)) throw new ContainerAudioError('unsupported-codec');
  const config = await track.getDecoderConfig();
  if (!config) throw new ContainerAudioError('unsupported-codec');
  const { EncodedPacketSink } = await mediabunny();
  const packets: EncodedPacket[] = [];
  try { for await (const packet of new EncodedPacketSink(track).packets()) packets.push(packet); } catch { throw new ContainerAudioError('damaged'); }
  if (packets.length === 0) throw new ContainerAudioError('damaged');
  const last = packets[packets.length - 1];
  const end = last.timestamp + last.duration;
  // F2: the readable packets must be the whole track. A parser that stops at the cut is not proof of completeness.
  const declared = await track.getDurationFromMetadata().catch(() => null);
  const tolerance = Math.max(0.15, 3 * last.duration);
  if (format === 'ogg') {
    if (!oggEndsCleanly(bytes)) throw new ContainerAudioError('damaged');
  } else if (format === 'webm') {
    if (!ebmlEndsCleanly(bytes) || (declared !== null && Math.abs(end - declared) > tolerance)) throw new ContainerAudioError('damaged');
  } else if (format === 'flac') {
    // Every frame must be whole (its CRC-16 checks), the last one included. A declared length (STREAMINFO total
    // samples) must match; zero means unknown (a non-seekable encoder), which is not damage (F4).
    // Codex's audit of 96f237ce, F2-R: with a declared count, every declared sample must be there: the match is to sample
    // precision (two samples and floating-point error), not a whole-frame allowance.
    const samplePrecision = 2 / config.sampleRate + 1e-6;
    if (!packets.every(packet => flacFrameIsWhole(packet.data)) || (declared !== null && Math.abs(end - declared) > samplePrecision)) {
      throw new ContainerAudioError('damaged');
    }
  } else if (declared === null || !(declared > 0) || Math.abs(end - declared) > tolerance) {
    // MP4 declares its length in moov; without it completeness cannot be confirmed.
    throw new ContainerAudioError('damaged');
  }
  const allTracks = (await input.getTracks()).length;
  return { input, format, track, info, codec, config, packets, end, onlyTrack: allTracks === 1 };
}

/**
 * v0.9.111 (Codex's audit of bfdd6d87, F1): which of these containers the bytes are, and that they are whole, with no
 * requirement about their audio. Saving an original asks this; transcription asks inspectContainerAudio. Ogg and
 * WebM must end cleanly; MP4 and FLAC must parse their track tables. Undefined when it is not one of them.
 */
export async function identifyContainer(bytes: Buffer): Promise<ContainerAudioFormat | undefined> {
  const { Input, BufferSource, ALL_FORMATS } = await mediabunny();
  const input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS });
  let format: ContainerAudioFormat | undefined;
  try { format = FORMAT_OF[(await input.getFormat()).name]; } catch { return undefined; }
  if (!format) return undefined;
  if (format === 'ogg' && !oggEndsCleanly(bytes)) throw new ContainerAudioError('damaged');
  if (format === 'webm' && !ebmlEndsCleanly(bytes)) throw new ContainerAudioError('damaged');
  try { await input.getTracks(); } catch { throw new ContainerAudioError('damaged'); }
  return format;
}

/** What a recording in one of these containers is, from its bytes. Undefined when it is not one of them. */
export async function inspectContainerAudio(bytes: Buffer): Promise<ContainerAudio | undefined> {
  let opened: Awaited<ReturnType<typeof open>>;
  try { opened = await open(bytes); } catch (error) {
    if (error instanceof ContainerAudioError && error.code === 'not-a-container') return undefined;
    throw error;
  }
  const { input, format, info, codec, config, end: seconds } = opened;
  if (!Number.isFinite(seconds) || seconds <= 0) throw new ContainerAudioError('damaged');
  const videoTracks = (await input.getVideoTracks()).length;
  return { format, codec, seconds, sampleRate: config.sampleRate, channels: config.numberOfChannels, track: info, videoTracks, upload: UPLOAD[format] };
}

function outputFor(mb: Mediabunny, format: ContainerAudioFormat) {
  const { Mp4OutputFormat, WebMOutputFormat, OggOutputFormat, FlacOutputFormat } = mb;
  return format === 'mp4' ? new Mp4OutputFormat() : format === 'webm' ? new WebMOutputFormat() : format === 'ogg' ? new OggOutputFormat() : new FlacOutputFormat();
}

/**
 * Split at encoded-packet boundaries into parts of at most `partSeconds` of core audio and at most `maxPartBytes`, each
 * with up to `prerollSeconds` of the packets before its core. A recording that fits one part is returned as itself.
 * v0.9.111 (slice C2b, Codex's audit of 649e927a, F3): `maxUploadSeconds`, when given, bounds each whole uploaded part,
 * preroll and last packet included, as a declared source counts it.
 */
export async function splitContainerAudio(bytes: Buffer, options: { partSeconds: number; prerollSeconds: number; maxPartBytes: number; maxUploadSeconds?: number }): Promise<ContainerAudioPart[]> {
  const mb = await mediabunny();
  const { Output, BufferTarget, EncodedAudioPacketSource, EncodedPacket } = mb;
  const { format, codec, config, packets, end, onlyTrack } = await open(bytes);
  const at = (index: number) => Math.max(0, packets[index].timestamp);
  // F1: the recording itself goes unchanged only when it holds nothing but the chosen audio track; otherwise even a
  // short one is remuxed, so no video or other audio track is uploaded.
  if (onlyTrack && end <= options.partSeconds && end <= (options.maxUploadSeconds ?? end) && bytes.length <= options.maxPartBytes) {
    return [{ bytes, startSeconds: 0, endSeconds: end, leadingSeconds: 0, packets: { first: 0, last: packets.length - 1 },
      payloadSha256: payloadHash(packets) }];
  }
  const prerollStart = (coreFirst: number) => {
    let prerollFirst = coreFirst;
    while (prerollFirst > 0 && packets[coreFirst].timestamp - packets[prerollFirst - 1].timestamp <= options.prerollSeconds) prerollFirst--;
    return prerollFirst;
  };
  // The whole upload of a part whose core is first..last: from its first preroll packet to the end of its last packet.
  const uploadSeconds = (coreFirst: number, coreLast: number) =>
    packets[coreLast].timestamp + packets[coreLast].duration - packets[prerollStart(coreFirst)].timestamp;
  const uploadFull = (coreFirst: number, coreLast: number) =>
    options.maxUploadSeconds !== undefined && uploadSeconds(coreFirst, coreLast) > options.maxUploadSeconds;
  // Core ranges: consecutive packets, cut where the window, the size budget or the whole upload length is reached.
  const cores: Array<[number, number]> = [];
  let first = 0; let size = 0;
  for (let index = 0; index < packets.length; index++) {
    const packetSize = packets[index].data.byteLength;
    const windowFull = index > first && (packets[index].timestamp - packets[first].timestamp >= options.partSeconds || uploadFull(first, index));
    const sizeFull = index > first && size + packetSize > options.maxPartBytes * 0.9;
    if (windowFull || sizeFull) { cores.push([first, index - 1]); first = index; size = 0; }
    size += packetSize;
  }
  cores.push([first, packets.length - 1]);
  const mux = async (coreFirst: number, coreLast: number): Promise<ContainerAudioPart> => {
    const prerollFirst = prerollStart(coreFirst);
    const carried = packets.slice(prerollFirst, coreLast + 1);
    const base = carried[0].timestamp;
    const output = new Output({ format: outputFor(mb, format), target: new BufferTarget() });
    const source = new EncodedAudioPacketSource(codec);
    output.addAudioTrack(source);
    await output.start();
    for (const [index, packet] of carried.entries()) {
      await source.add(new EncodedPacket(packet.data, packet.type, packet.timestamp - base, packet.duration), index === 0 ? { decoderConfig: config } : undefined);
    }
    await output.finalize();
    return { bytes: Buffer.from((output.target as BufferTarget).buffer!), startSeconds: coreFirst === 0 ? 0 : at(coreFirst),
      endSeconds: coreLast === packets.length - 1 ? end : at(coreLast + 1), leadingSeconds: Math.max(0, packets[coreFirst].timestamp - base),
      packets: { first: prerollFirst, last: coreLast }, payloadSha256: payloadHash(carried) };
  };
  // A muxed part over the source limit (container headers and preroll count too), or a whole upload longer than the
  // source accepts, is split again, in halves, until it fits; one packet that cannot fit is refused.
  const parts: ContainerAudioPart[] = [];
  const pending = [...cores];
  while (pending.length) {
    const [coreFirst, coreLast] = pending.shift()!;
    const part = uploadFull(coreFirst, coreLast) ? undefined : await mux(coreFirst, coreLast);
    if (part && part.bytes.length <= options.maxPartBytes) { parts.push(part); continue; }
    if (coreFirst === coreLast) throw new ContainerAudioError('part-too-large');
    const middle = Math.floor((coreFirst + coreLast) / 2);
    pending.unshift([coreFirst, middle], [middle + 1, coreLast]);
  }
  // The cores must cover the whole track, in order, with no hole.
  if (parts[0].startSeconds !== 0 || parts[parts.length - 1].endSeconds !== end
    || parts.some((part, index) => index > 0 && part.startSeconds !== parts[index - 1].endSeconds)) throw new ContainerAudioError('coverage-gap');
  return parts;
}

function payloadHash(packets: readonly EncodedPacket[]): string {
  const hash = createHash('sha256');
  for (const packet of packets) hash.update(packet.data);
  return hash.digest('hex');
}
