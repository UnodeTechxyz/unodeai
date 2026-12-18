import { describe, expect, it } from 'vitest';
import { pcmToVoiceWav, validVoiceWav, VoiceCaptureProtocol, voiceControlFrame, VOICE_MAX_PCM } from '../VoiceCaptureProtocol';

function frame(type: number, payload = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(5); header[0] = type; header.writeUInt32LE(payload.length, 1);
  return Buffer.concat([header, payload]);
}
describe('Voice capture protocol', () => {
  it('encodes only fixed session-bound controls', () => {
    const id = '12345678-1234-1234-1234-123456789abc';
    for (const [name, code] of [['stop', 4], ['cancel', 5], ['lease', 6]] as const) {
      const control = voiceControlFrame(name, id);
      expect(control.length).toBe(41);
      expect(control[0]).toBe(code);
      expect(control.readUInt32LE(1)).toBe(36);
      expect(control.subarray(5).toString()).toBe(id);
    }
    expect(() => voiceControlFrame('stop', 'not a session')).toThrow();
  });
  it('accepts fragmented ordered frames with exactly the sample cap and canonical WAV', () => {
    const parser = new VoiceCaptureProtocol('session', 2);
    const stream = Buffer.concat([frame(1, Buffer.from('session')), frame(2, Buffer.from([1, 2, 3, 4])), frame(3)]);
    for (const byte of stream) parser.push(Buffer.from([byte]));
    const { wav, samples } = parser.finish();
    expect(samples).toBe(2);
    expect(wav.subarray(44)).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(wav.readUInt32LE(4)).toBe(40);
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt32LE(40)).toBe(4);
    expect(validVoiceWav(wav, samples, 2)).toBe(true);
    expect(validVoiceWav(wav, samples, 1)).toBe(false);
  });
  it('accepts one Cap directly before Released and refuses PCM or any other frame after Cap', () => {
    const start = frame(1, Buffer.from('session'));
    const pcm = frame(2, Buffer.from([1, 0]));
    const parser = new VoiceCaptureProtocol('session', 2);
    parser.push(Buffer.concat([start, pcm, frame(7), frame(3)]));
    expect(parser.isReady).toBe(true);
    expect(parser.isCapped).toBe(true);
    expect(parser.finish().samples).toBe(1);
    for (const frames of [[frame(7)], [start, frame(7, Buffer.alloc(1))],
      [start, pcm, frame(7), pcm], [start, pcm, frame(7), frame(7)],
      [start, pcm, frame(7), start]]) {
      const invalid = new VoiceCaptureProtocol('session', 2);
      expect(() => invalid.push(Buffer.concat(frames))).toThrow();
    }
  });
  it('accepts a cancellation receipt before Ready without allowing audio finalization', () => {
    const parser = new VoiceCaptureProtocol('session', 2);
    parser.cancelAudio();
    parser.push(frame(3));
    expect(parser.isReleased).toBe(true);
    expect(() => parser.finish()).toThrow();
    const malformed = new VoiceCaptureProtocol('session', 2);
    malformed.cancelAudio();
    expect(() => malformed.push(frame(3, Buffer.alloc(1)))).toThrow();
    expect(malformed.isReleased).toBe(false);
    const active = new VoiceCaptureProtocol('session', 2);
    expect(() => active.push(frame(3))).toThrow();
  });
  it('rejects over-cap, odd, empty, wrong-session, late and truncated frames', () => {
    const ready = frame(1, Buffer.from('session'));
    for (const stream of [
      frame(2, Buffer.alloc(2)), frame(1, Buffer.from('another')),
      Buffer.concat([ready, frame(2, Buffer.alloc(6))]),
      Buffer.concat([ready, frame(2, Buffer.alloc(1))]),
      Buffer.concat([ready, frame(2)]),
      Buffer.concat([ready, frame(3), frame(2, Buffer.alloc(2))]),
    ]) {
      const parser = new VoiceCaptureProtocol('session', 2);
      expect(() => parser.push(stream)).toThrow();
      expect(() => parser.finish()).toThrow();
    }
    const oversizeFrame = new VoiceCaptureProtocol('session', VOICE_MAX_PCM / 2);
    expect(() => oversizeFrame.push(Buffer.concat([ready, frame(2, Buffer.alloc(32_002))]))).toThrow();
    const unreleased = new VoiceCaptureProtocol('session', 2);
    unreleased.push(Buffer.concat([ready, frame(2, Buffer.alloc(2))]));
    expect(() => unreleased.finish()).toThrow();
    const truncated = new VoiceCaptureProtocol('session', 2);
    truncated.push(Buffer.concat([ready, frame(2, Buffer.alloc(2)), frame(3).subarray(0, 4)]));
    expect(() => truncated.finish()).toThrow();
    expect(() => pcmToVoiceWav(Buffer.alloc(VOICE_MAX_PCM + 2))).toThrow();
    expect(() => pcmToVoiceWav(Buffer.alloc(0))).toThrow();
  });
});

describe('stream capture protocol', () => {
  const ready = frame(1, Buffer.from('session'));
  it('delivers complete validated frames synchronously, without allocating a recording', () => {
    const copies: Buffer[] = [], borrowed: Buffer[] = [];
    const parser = new VoiceCaptureProtocol('session', 3, pcm => {
      copies.push(Buffer.from(pcm)); borrowed.push(pcm);
    });
    expect((parser as unknown as { pcm?: Buffer }).pcm).toBeUndefined();
    const pcm = frame(2, Buffer.from([1, 2, 3, 4]));
    parser.push(Buffer.concat([ready, pcm.subarray(0, 6)]));
    expect(copies).toEqual([]);
    parser.push(Buffer.concat([pcm.subarray(6), frame(2, Buffer.from([5, 6])), frame(7), frame(3)]));
    expect(copies).toEqual([Buffer.from([1, 2, 3, 4]), Buffer.from([5, 6])]);
    expect(borrowed.every(b => b.every(v => v === 0))).toBe(true);
    expect(parser.isCapped).toBe(true);
    expect(parser.finishStream()).toEqual({ samples: 3 });
    expect(() => parser.finishStream()).toThrow();
  });
  it('allows empty stream only after release, but not empty batch', () => {
    const stream = new VoiceCaptureProtocol('session', 1, () => {});
    stream.push(Buffer.concat([ready, frame(3)]));
    expect(stream.finishStream()).toEqual({ samples: 0 });
    const batch = new VoiceCaptureProtocol('session', 1);
    batch.push(Buffer.concat([ready, frame(3)]));
    expect(() => batch.finish()).toThrow();
  });
  it('checks cumulative cap, frame order, identity, lengths and late bytes in stream mode', () => {
    for (const frames of [
      [frame(2, Buffer.alloc(2))], [frame(1, Buffer.from('another'))],
      [ready, frame(2, Buffer.alloc(1))], [ready, frame(2)],
      [ready, frame(2, Buffer.alloc(4)), frame(2, Buffer.alloc(2))],
      [ready, frame(7), frame(2, Buffer.alloc(2))],
      [ready, frame(3), Buffer.from([1])],
      [ready, frame(2, Buffer.alloc(32002))],
    ]) {
      const parser = new VoiceCaptureProtocol('session', 2, () => {});
      expect(() => parser.push(Buffer.concat(frames))).toThrow();
      expect(parser.isReleased).toBe(false);
      expect(() => parser.finishStream()).toThrow();
    }
    for (const suffix of [Buffer.alloc(0), frame(3).subarray(0, 4), frame(7)]) {
      const parser = new VoiceCaptureProtocol('session', 2, () => {});
      parser.push(Buffer.concat([ready, suffix]));
      expect(() => parser.finishStream()).toThrow();
    }
  });
  it('cancel wipes partial PCM and suppresses future sink calls, while still accepting release proof', () => {
    const copies: Buffer[] = [];
    const parser = new VoiceCaptureProtocol('session', 4, pcm => copies.push(Buffer.from(pcm)));
    const pcm = frame(2, Buffer.from([1, 2, 3, 4]));
    parser.push(Buffer.concat([ready, pcm.subarray(0, 7)]));
    const partial = (parser as unknown as { payload: Buffer }).payload;
    expect(partial).toEqual(Buffer.from([1, 2, 0, 0]));
    parser.cancelAudio();
    expect(partial).toEqual(Buffer.alloc(4));
    parser.push(Buffer.concat([pcm.subarray(7), frame(2, Buffer.from([5, 6])), frame(3)]));
    expect(copies).toEqual([]);
    expect(partial).toEqual(Buffer.alloc(4));
    expect(parser.isReleased).toBe(true);
    expect(() => parser.finishStream()).toThrow();
  });
  it('wipes the borrowed payload and invalidates release on a throwing sink', () => {
    let borrowed!: Buffer;
    const parser = new VoiceCaptureProtocol('session', 2, pcm => { borrowed = pcm; throw new Error('sink'); });
    expect(() => parser.push(Buffer.concat([ready, frame(2, Buffer.from([1, 2])), frame(3)]))).toThrow('sink');
    expect(borrowed).toEqual(Buffer.alloc(2));
    expect(parser.isReleased).toBe(false);
    expect(() => parser.finishStream()).toThrow();
  });
});
