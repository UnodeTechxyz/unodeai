/**
 * v0.9.111 (slice D, design §6): real compressed recordings (made by scripts/generate-audio-container-fixtures.mjs with
 * ffmpeg, see fixtures/audio/manifest.json) read and split by the real Mediabunny parser and muxer. Parts are the same
 * container and codec, cut at packet boundaries, payloads unchanged, with preroll, and their cores cover the whole
 * track with no hole. MP3 in a .mpga file stays with the existing frame splitter.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ALL_FORMATS, BufferSource, EncodedPacketSink, Input } from 'mediabunny';
import { ContainerAudioError, ebmlEndsCleanly, flacFrameIsWhole, inspectContainerAudio, oggEndsCleanly, splitContainerAudio } from '../ContainerAudio';
import { inspectTranscriptionAudio } from '../TranscriptionAudio';

const fixture = (name: string) => readFileSync(path.join(__dirname, 'fixtures', 'audio', name));
const GROUPS = [
  ['speech-aac.m4a', 'mp4', 'aac', 'audio/mp4'],
  ['speech-opus.webm', 'webm', 'opus', 'audio/webm'],
  ['speech-opus.ogg', 'ogg', 'opus', 'audio/ogg'],
  ['speech-vorbis.ogg', 'ogg', 'vorbis', 'audio/ogg'],
  ['speech.flac', 'flac', 'flac', 'audio/flac'],
] as const;

async function packetsOf(bytes: Buffer) {
  const input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS });
  const track = (await input.getAudioTracks())[0];
  const packets: Uint8Array[] = [];
  for await (const packet of new EncodedPacketSink(track).packets()) packets.push(packet.data);
  return { codec: track.codec, packets, videoTracks: (await input.getVideoTracks()).length, audioTracks: (await input.getAudioTracks()).length,
    language: track.languageCode, seconds: await track.computeDuration() };
}

describe('recordings in MP4, WebM, Ogg and FLAC containers', () => {
  it.each(GROUPS)('identifies %s as %s/%s from its bytes', async (name, format, codec, mime) => {
    const audio = await inspectContainerAudio(fixture(name));
    expect(audio).toMatchObject({ format, codec, channels: 1, track: { index: 0, count: 1 }, videoTracks: 0, upload: { mime } });
    expect(audio!.seconds).toBeGreaterThan(16.9);
    expect(audio!.seconds).toBeLessThan(17.4);
  });

  it.each(GROUPS)('splits %s at packet boundaries into same-codec parts that cover the whole track', async (name, _format, codec) => {
    const bytes = fixture(name);
    const source = await packetsOf(bytes);
    const parts = await splitContainerAudio(bytes, { partSeconds: 5, prerollSeconds: 0.3, maxPartBytes: 25_000_000 });
    expect(parts.length).toBeGreaterThanOrEqual(3);
    expect(parts[0].startSeconds).toBe(0);
    for (const [index, part] of parts.entries()) {
      if (index > 0) {
        expect(part.startSeconds).toBe(parts[index - 1].endSeconds);
        expect(part.leadingSeconds).toBeGreaterThan(0);
        expect(part.leadingSeconds).toBeLessThanOrEqual(0.3 + 0.1);
      }
      const back = await packetsOf(part.bytes);
      expect(back.codec).toBe(codec);
      const expected = source.packets.slice(part.packets.first, part.packets.last + 1);
      expect(back.packets.length).toBe(expected.length);
      expect(back.packets.every((data, at) => Buffer.from(data).equals(Buffer.from(expected[at])))).toBe(true);
      const hash = createHash('sha256'); for (const data of expected) hash.update(data);
      expect(part.payloadSha256).toBe(hash.digest('hex'));
    }
    expect(parts.at(-1)!.endSeconds).toBeCloseTo(source.seconds, 1);
  });

  it('cuts by size too, and refuses a part that cannot fit the source limit', async () => {
    const bytes = fixture('speech-opus.ogg');
    const parts = await splitContainerAudio(bytes, { partSeconds: 240, prerollSeconds: 0.3, maxPartBytes: 8_000 });
    expect(parts.length).toBeGreaterThanOrEqual(3);
    expect(parts.every(part => part.bytes.length <= 8_000)).toBe(true);
    await expect(splitContainerAudio(bytes, { partSeconds: 240, prerollSeconds: 0.3, maxPartBytes: 200 })).rejects.toMatchObject({ code: 'part-too-large' });
  });

  it('returns a short recording unchanged as its one part', async () => {
    const bytes = fixture('speech-aac.m4a');
    const [only, ...rest] = await splitContainerAudio(bytes, { partSeconds: 240, prerollSeconds: 0.3, maxPartBytes: 25_000_000 });
    expect(rest).toEqual([]);
    expect(only.bytes).toBe(bytes);
    expect(only).toMatchObject({ startSeconds: 0, leadingSeconds: 0 });
  });

  it('uploads only the audio of a recording with a video track', async () => {
    const bytes = fixture('clip-with-video.mp4');
    const audio = await inspectContainerAudio(bytes);
    expect(audio).toMatchObject({ format: 'mp4', codec: 'aac', videoTracks: 1 });
    const parts = await splitContainerAudio(bytes, { partSeconds: 1, prerollSeconds: 0.2, maxPartBytes: 25_000_000 });
    expect(parts.length).toBeGreaterThanOrEqual(2);
    for (const part of parts) expect((await packetsOf(part.bytes)).videoTracks).toBe(0);
  });

  it('leaves MP3 in a .mpga file, WAV and non-audio bytes to the existing paths, and refuses a damaged container', async () => {
    const mpga = fixture('speech-mp3.mpga');
    expect(await inspectContainerAudio(mpga)).toBeUndefined();
    expect(inspectTranscriptionAudio(mpga)).toMatchObject({ format: 'mp3' });
    expect(await inspectContainerAudio(Buffer.from('not audio at all'))).toBeUndefined();
    const truncated = fixture('speech-opus.webm').subarray(0, 200);
    await expect((async () => {
      const audio = await inspectContainerAudio(truncated);
      if (audio) await splitContainerAudio(truncated, { partSeconds: 5, prerollSeconds: 0.3, maxPartBytes: 25_000_000 });
      else throw new ContainerAudioError('damaged');
    })()).rejects.toBeInstanceOf(ContainerAudioError);
  });
});

// Codex's audit of 8f3c4ea8, F1-F3, through the real parser and muxer on real recordings.
describe('one chosen audio track, and only a whole recording', () => {
  const ONE_PART = { partSeconds: 240, prerollSeconds: 0.3, maxPartBytes: 25_000_000 };

  it('F1: a short recording with a video track or a second audio track is remuxed to the chosen audio track alone', async () => {
    const video = fixture('clip-with-video.mp4');
    const [part] = await splitContainerAudio(video, ONE_PART);
    expect(part.bytes).not.toBe(video);
    expect(await packetsOf(part.bytes)).toMatchObject({ videoTracks: 0, audioTracks: 1, codec: 'aac' });
    const two = fixture('two-tracks-second-default.webm');
    const parts = await splitContainerAudio(two, ONE_PART);
    expect(parts).toHaveLength(1);
    expect(await packetsOf(parts[0].bytes)).toMatchObject({ audioTracks: 1, videoTracks: 0 });
    // A recording that is only its one audio track still goes unchanged.
    const plain = fixture('speech-opus.webm');
    expect((await splitContainerAudio(plain, ONE_PART))[0].bytes).toBe(plain);
  });

  it('F3: the default audio track is chosen, else the first, and the reason says which', async () => {
    expect((await inspectContainerAudio(fixture('two-tracks-second-default.webm')))?.track).toEqual({ index: 1, count: 2, language: 'fra', reason: 'default' });
    expect((await inspectContainerAudio(fixture('two-tracks-no-default.webm')))?.track).toEqual({ index: 0, count: 2, language: 'eng', reason: 'first' });
    expect((await inspectContainerAudio(fixture('speech-opus.webm')))?.track).toMatchObject({ index: 0, count: 1, reason: 'first' });
    // The part carries the chosen (French, second) track's packets.
    const chosen = await splitContainerAudio(fixture('two-tracks-second-default.webm'), { partSeconds: 5, prerollSeconds: 0.3, maxPartBytes: 25_000_000 });
    const input = new Input({ source: new BufferSource(fixture('two-tracks-second-default.webm')), formats: ALL_FORMATS });
    const french = (await input.getAudioTracks())[1];
    const source: Uint8Array[] = []; for await (const packet of new EncodedPacketSink(french).packets()) source.push(packet.data);
    const back = await packetsOf(chosen[0].bytes);
    expect(back.packets.every((data, at) => Buffer.from(data).equals(Buffer.from(source[chosen[0].packets.first + at])))).toBe(true);
  });

  it.each(['speech-opus.webm', 'speech-opus.ogg', 'speech-vorbis.ogg', 'speech.flac', 'speech-aac.m4a', 'speech-opus-live.webm'])(
    'F2: %s cut short is refused, not split as if it were whole', async (name) => {
      const full = fixture(name);
      expect(await inspectContainerAudio(full)).toBeDefined();
      for (const share of [0.5, 0.9]) {
        const cut = full.subarray(0, Math.floor(full.length * share));
        const inspected = inspectContainerAudio(cut);
        await expect(inspected.then(audio => audio === undefined ? 'not-a-container' : 'accepted', error => (error as ContainerAudioError).code))
          .resolves.toMatch(/^(damaged|not-a-container)$/);
        await expect(splitContainerAudio(cut, { partSeconds: 5, prerollSeconds: 0.3, maxPartBytes: 25_000_000 })).rejects.toBeInstanceOf(ContainerAudioError);
      }
    });

  it('F2: a live WebM with no declared duration is whole when its elements end at the last byte', async () => {
    const live = fixture('speech-opus-live.webm');
    expect(ebmlEndsCleanly(live)).toBe(true);
    expect(ebmlEndsCleanly(live.subarray(0, live.length - 7))).toBe(false);
    const parts = await splitContainerAudio(live, { partSeconds: 5, prerollSeconds: 0.3, maxPartBytes: 25_000_000 });
    expect(parts.at(-1)!.endSeconds).toBeGreaterThan(16.9);
    expect(oggEndsCleanly(fixture('speech-opus.ogg'))).toBe(true);
    expect(oggEndsCleanly(Buffer.concat([fixture('speech-opus.ogg'), Buffer.from([0])]))).toBe(false);
  });

  // Codex's audit of 9d087c22, F4: zero total samples means unknown, not damage. Every frame is intact, so it is accepted.
  it('F4: a FLAC with an unknown sample count and whole frames is accepted and split', async () => {
    const flac = Buffer.from(fixture('speech.flac'));
    // STREAMINFO starts at byte 8; its 36-bit total-samples field is the low nibble of byte 21 and bytes 22-25.
    flac[21] &= 0xf0; flac.fill(0, 22, 26);
    const audio = await inspectContainerAudio(flac);
    expect(audio).toMatchObject({ format: 'flac', codec: 'flac' });
    expect(audio!.seconds).toBeGreaterThan(17);
    const parts = await splitContainerAudio(flac, { partSeconds: 5, prerollSeconds: 0.3, maxPartBytes: 25_000_000 });
    const source = await packetsOf(fixture('speech.flac'));
    const joined = (await Promise.all(parts.map(part => packetsOf(part.bytes)))).flatMap((back, at) => back.packets.slice(at === 0 ? 0 : parts[at].packets.first < parts[at - 1].packets.last + 1 ? parts[at - 1].packets.last + 1 - parts[at].packets.first : 0));
    expect(joined.length).toBe(source.packets.length);
    expect(joined.every((data, at) => Buffer.from(data).equals(Buffer.from(source.packets[at])))).toBe(true);
  });

  // F2-R: a cut terminal FLAC frame (its CRC-16 footer short or missing) is refused, with or without a declared count.
  it.each([2, 7, 40])('F2-R: a FLAC cut %i bytes short is refused, its last frame incomplete', async (cut) => {
    const flac = fixture('speech.flac');
    const short = flac.subarray(0, flac.length - cut);
    await expect(inspectContainerAudio(short)).rejects.toMatchObject({ code: 'damaged' });
    await expect(splitContainerAudio(short, { partSeconds: 240, prerollSeconds: 0.3, maxPartBytes: 25_000_000 })).rejects.toMatchObject({ code: 'damaged' });
    const unknown = Buffer.from(short); unknown[21] &= 0xf0; unknown.fill(0, 22, 26);
    await expect(inspectContainerAudio(unknown)).rejects.toMatchObject({ code: 'damaged' });
  });

  // Codex's audit of 96f237ce, F2-R: whole frames removed from the tail, with the declared count kept, are missing samples.
  it.each([1, 3])('F2-R: a FLAC missing its last %i whole frame(s), count still declared, is refused', async (frames) => {
    const flac = fixture('speech.flac');
    const { packets } = await packetsOf(flac);
    const tail = packets.slice(-frames).reduce((n, data) => n + data.byteLength, 0);
    const short = flac.subarray(0, flac.length - tail);
    await expect(inspectContainerAudio(short)).rejects.toMatchObject({ code: 'damaged' });
    await expect(splitContainerAudio(short, { partSeconds: 240, prerollSeconds: 0.3, maxPartBytes: 25_000_000 })).rejects.toMatchObject({ code: 'damaged' });
    // With the count unknown the same bytes end at a frame boundary: whole, as far as the file can show.
    const unknown = Buffer.from(short); unknown[21] &= 0xf0; unknown.fill(0, 22, 26);
    expect(await inspectContainerAudio(unknown)).toMatchObject({ format: 'flac' });
  });

  it('F2-R: every frame of the committed FLAC passes its CRC-16, and a changed byte fails it', async () => {
    const { packets } = await packetsOf(fixture('speech.flac'));
    expect(packets.every(flacFrameIsWhole)).toBe(true);
    const broken = Uint8Array.from(packets[3]); broken[10] ^= 0x01;
    expect(flacFrameIsWhole(broken)).toBe(false);
    expect(flacFrameIsWhole(packets[3].subarray(0, packets[3].length - 2))).toBe(false);
  });
});

// v0.9.111 (slice C2b, Codex's audit of 649e927a, F3): `maxUploadSeconds` bounds each whole uploaded part, preroll and the
// last packet included, for every container; the cores still cover the track, and a limit no packet can meet is refused.
describe('the whole upload length of each part', () => {
  it.each(GROUPS)('%s: every part, preroll included, is at most 5 s, in as few parts as that allows', async (name) => {
    const bytes = fixture(name);
    const parts = await splitContainerAudio(bytes, { partSeconds: 5, prerollSeconds: 0.3, maxPartBytes: 25_000_000, maxUploadSeconds: 5 });
    for (const part of parts) expect((await packetsOf(part.bytes)).seconds, `${name} part at ${part.startSeconds}`).toBeLessThanOrEqual(5);
    const total = (await packetsOf(bytes)).seconds;
    // Cut by the whole upload length, not by halving: about one part per 4.6 s of core audio.
    expect(parts.length).toBeLessThanOrEqual(Math.ceil(total / 4.4));
    expect(parts[0].startSeconds).toBe(0);
    for (let index = 1; index < parts.length; index++) expect(parts[index].startSeconds).toBe(parts[index - 1].endSeconds);
  });

  it('refuses a limit shorter than one packet with its preroll, rather than sending a longer part', async () => {
    await expect(splitContainerAudio(fixture('speech-opus.ogg'), { partSeconds: 240, prerollSeconds: 0.3, maxPartBytes: 25_000_000, maxUploadSeconds: 0.01 }))
      .rejects.toMatchObject({ code: 'part-too-large' });
  });
});
