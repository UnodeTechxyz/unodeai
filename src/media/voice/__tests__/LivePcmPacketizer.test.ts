import { describe, expect, it, vi } from 'vitest';
import { LivePcmPacketizer } from '../LivePcmPacketizer';

function waveform(count: number, sample: (index: number) => number): Buffer {
  const pcm = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) pcm.writeInt16LE(Math.round(sample(i)), i * 2);
  return pcm;
}

function convert(pcm: Buffer, chunkSamples = pcm.length / 2 || 1): Buffer[] {
  const packets: Buffer[] = [];
  const packetizer = new LivePcmPacketizer(packet => packets.push(Buffer.from(packet)));
  for (let i = 0; i < pcm.length; i += chunkSamples * 2) packetizer.push(pcm.subarray(i, i + chunkSamples * 2));
  packetizer.finish();
  packetizer.finish();
  return packets;
}

describe('live PCM packetizer', () => {
  it('preserves signed LE DC including extrema, silence and odd sample counts', () => {
    for (const value of [-32768, -257, 0, 257, 32767]) {
      for (const n of [1, 2, 3, 49, 1601]) {
        expect(Buffer.concat(convert(waveform(n, () => value), 1))).toEqual(waveform(Math.floor(n * 3 / 2), () => value));
      }
    }
    expect(convert(Buffer.alloc(0))).toEqual([]);
  });

  it('is byte-identical across single sample and arbitrary frame boundaries, including impulse and extrema', () => {
    const input = waveform(5003, i => i === 30 ? 32767 : i === 31 ? -32768 : 0);
    const step = waveform(5003, i => i % 500 < 250 ? -32768 : 32767);
    for (const pcm of [input, step, waveform(5003, i => 18000 * Math.sin(i * 0.7))]) {
      const expected = convert(pcm);
      expect(expected.map(p => p.length)).toEqual([4800, 4800, 4800, 608]);
      for (const n of [1, 7, 47, 1600]) expect(convert(pcm, n)).toEqual(expected);
    }
  });

  it('retains speech-band tone amplitude/phase and rejects interpolation images', () => {
    // Exclude the edge-extension transient; compare directly with ideal 24 kHz sampling.
    for (const hz of [250, 1000, 3400, 6000]) {
      const pcm = waveform(16000, i => 16000 * Math.sin(2 * Math.PI * hz * i / 16000));
      const output = Buffer.concat(convert(pcm, 127));
      expect(output.length).toBe(48000);
      let signal = 0, error = 0;
      for (let i = 100; i < 23900; i++) {
        const ideal = 16000 * Math.sin(2 * Math.PI * hz * i / 24000);
        signal += ideal ** 2;
        error += (output.readInt16LE(2 * i) - ideal) ** 2;
      }
      // >40 dB waveform SNR also bounds spectral image energy and phase error.
      expect(Math.sqrt(error / signal)).toBeLessThan(0.01);
    }
  });

  it('saturates filter overshoot instead of wrapping', () => {
    const pcm = waveform(100, i => i < 50 ? -32768 : 32767);
    const out = Buffer.concat(convert(pcm));
    expect(out.readInt16LE(2 * 72)).toBe(-32768);
    expect(out.readInt16LE(2 * 76)).toBe(32767);
  });

  it('emits source-paced full packets and flushes a short even tail exactly once', () => {
    const sizes: number[] = [];
    const borrowed: Buffer[] = [];
    const p = new LivePcmPacketizer(packet => { sizes.push(packet.length); borrowed.push(packet); });
    p.push(waveform(1600, () => 100));
    expect(sizes).toEqual([]); // finite filter lookahead, not clock padding
    p.push(waveform(25, () => 100));
    expect(sizes).toEqual([4800]);
    p.finish();
    p.finish();
    expect(sizes).toEqual([4800, 74]);
    expect(borrowed.every(b => b.every(v => v === 0))).toBe(true);
    expect(() => p.push(Buffer.alloc(2))).toThrow();
  });

  it('accepts exactly 60 seconds but rejects overflow before processing the next chunk', () => {
    const sizes: number[] = [];
    const p = new LivePcmPacketizer(packet => sizes.push(packet.length));
    p.push(Buffer.alloc(1920000));
    p.finish();
    expect(sizes).toEqual(Array(600).fill(4800));
    const before = sizes.length;
    expect(before).toBe(600);
    const sink = vi.fn();
    const overflow = new LivePcmPacketizer(sink);
    expect(() => overflow.push(Buffer.alloc(1920002))).toThrow();
    overflow.finish();
    expect(sink).not.toHaveBeenCalled();
    const cumulative = new LivePcmPacketizer(sink);
    cumulative.push(Buffer.alloc(2));
    expect(() => cumulative.push(Buffer.alloc(1920000))).toThrow();
    expect(sink).not.toHaveBeenCalled();
  });

  it('wipes pending/filter buffers on cancel, invalid length and sink error', () => {
    for (const action of ['cancel', 'odd', 'throw'] as const) {
      const sink = vi.fn(() => { if (action === 'throw') throw new Error('fatal sink'); });
      const p = new LivePcmPacketizer(sink);
      const state = p as unknown as { history: Int16Array; packet: Buffer; first: number; last: number };
      p.push(waveform(100, () => 0x1234));
      expect(state.history.some(v => v !== 0)).toBe(true);
      if (action === 'cancel') p.cancel();
      else expect(() => p.push(action === 'odd' ? Buffer.alloc(1) : waveform(1600, () => 100))).toThrow();
      p.finish();
      expect(state.history.every(v => v === 0)).toBe(true);
      expect(state.packet.every(v => v === 0)).toBe(true);
      expect([state.first, state.last]).toEqual([0, 0]);
      expect(sink).toHaveBeenCalledTimes(action === 'throw' ? 1 : 0);
    }
  });
});
