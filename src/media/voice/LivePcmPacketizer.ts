import { VOICE_MAX_PCM } from './VoiceCaptureProtocol';

export const LIVE_PCM_PACKET_BYTES = 4_800;
const MAX_INPUT_SAMPLES = VOICE_MAX_PCM / 2;
const RADIUS = 24;
const TAPS = RADIUS * 2 + 1;

// Three fractional phases of a Blackman-windowed low-pass sinc (cutoff 7.2 kHz
// at the source rate). Normalize each phase for unity DC gain. The symmetric
// kernel needs 24 samples of lookahead, extended at the two capture edges.
const PHASES = Array.from({ length: 3 }, (_, phase) => {
  const weights = Array.from({ length: TAPS }, (_, tap) => {
    const x = tap - RADIUS - phase / 3;
    if (Math.abs(x) > RADIUS) return 0;
    const sinc = x === 0 ? 0.9 : Math.sin(Math.PI * 0.9 * x) / (Math.PI * x);
    return sinc * (0.42 + 0.5 * Math.cos(Math.PI * x / RADIUS) + 0.08 * Math.cos(2 * Math.PI * x / RADIUS));
  });
  const sum = weights.reduce((a, b) => a + b, 0);
  return weights.map(weight => weight / sum);
});

/** Source-paced 16 kHz mono PCM16 LE -> 24 kHz mono PCM16 LE.
 * The synchronous sink must consume or copy the borrowed packet before returning.
 * Finish only after a clean capture release; cancel discards the pending tail. */
export class LivePcmPacketizer {
  private readonly history = new Int16Array(TAPS);
  private readonly packet = Buffer.alloc(LIVE_PCM_PACKET_BYTES);
  private inputSamples = 0;
  private outputSamples = 0;
  private packetUsed = 0;
  private first = 0;
  private last = 0;
  private closed = false;
  private busy = false;

  constructor(private readonly sink: (packet: Buffer) => void) {}

  push(pcm: Buffer): void {
    if (this.closed || this.busy) throw new Error('Inactive live PCM packetizer');
    this.busy = true;
    try {
      if (pcm.length % 2 || this.inputSamples + pcm.length / 2 > MAX_INPUT_SAMPLES) throw new Error('Invalid live PCM length');
      for (let offset = 0; offset < pcm.length && !this.closed; offset += 2) {
        this.last = pcm.readInt16LE(offset);
        if (!this.inputSamples) this.first = this.last;
        this.history[this.inputSamples % TAPS] = this.last;
        this.inputSamples++;
        this.drain(false);
      }
    } catch (error) { this.cancel(); throw error; }
    finally { this.busy = false; }
  }

  finish(): void {
    if (this.closed) return;
    if (this.busy) throw new Error('Live PCM packetizer is busy');
    this.busy = true;
    try {
      this.drain(true);
      if (!this.closed && this.packetUsed) this.emit();
    } finally { this.cancel(); this.busy = false; }
  }

  cancel(): void {
    this.closed = true;
    this.history.fill(0);
    this.packet.fill(0);
    this.packetUsed = 0;
    this.first = this.last = 0;
  }

  private drain(finishing: boolean): void {
    const target = Math.floor(3 * this.inputSamples / 2);
    while (!this.closed && this.outputSamples < target) {
      const position = 2 * this.outputSamples;
      const center = Math.floor(position / 3);
      if (!finishing && center + RADIUS >= this.inputSamples) break;
      const weights = PHASES[position % 3];
      let value = 0;
      for (let tap = 0; tap < TAPS; tap++) {
        const index = center + tap - RADIUS;
        const sample = index < 0 ? this.first : index >= this.inputSamples ? this.last : this.history[index % TAPS];
        value += sample * weights[tap];
      }
      this.packet.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(value))), this.packetUsed);
      this.outputSamples++;
      this.packetUsed += 2;
      if (this.packetUsed === LIVE_PCM_PACKET_BYTES) this.emit();
    }
  }

  private emit(): void {
    try { this.sink(this.packet.subarray(0, this.packetUsed)); }
    finally { this.packet.fill(0); this.packetUsed = 0; }
  }
}
