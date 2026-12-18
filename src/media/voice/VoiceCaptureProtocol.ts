export const VOICE_SAMPLE_RATE = 16_000;
export const VOICE_BYTES_PER_SECOND = 32_000;
export const VOICE_WAV_HEADER = 44;
export const VOICE_MAX_SECONDS = 60;
export const VOICE_MAX_PCM = VOICE_BYTES_PER_SECOND * VOICE_MAX_SECONDS;
const MAX_FRAME = 32_000;

/** A canonical PCM WAV, without metadata or trailing bytes. */
export function pcmToVoiceWav(pcm: Buffer): Buffer {
  if (!pcm.length || pcm.length % 2 || pcm.length > VOICE_MAX_PCM) throw new Error('Invalid voice PCM');
  const wav = Buffer.alloc(VOICE_WAV_HEADER + pcm.length);
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(VOICE_SAMPLE_RATE, 24); wav.writeUInt32LE(VOICE_BYTES_PER_SECOND, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36);
  wav.writeUInt32LE(pcm.length, 40); pcm.copy(wav, VOICE_WAV_HEADER);
  return wav;
}

export function validVoiceWav(wav: Buffer, samples: number, maxSamples: number): boolean {
  if (!Number.isSafeInteger(samples) || samples < 1 || samples > maxSamples || samples > VOICE_MAX_PCM / 2
    || wav.length !== VOICE_WAV_HEADER + samples * 2) return false;
  const canonical = pcmToVoiceWav(wav.subarray(VOICE_WAV_HEADER));
  try { return canonical.subarray(0, VOICE_WAV_HEADER).equals(wav.subarray(0, VOICE_WAV_HEADER)); }
  finally { canonical.fill(0); }
}

/** Private pipe frames: type byte, LE uint32 payload length, payload. Ready carries the session id;
 * PCM carries even bytes; Cap (type 7) and Released are empty. Cap must immediately precede Released.
 * Child exit codes: 0 after successful release, 10 permission denied, 11 device unavailable,
 * 12 device lost, 13 failure, 14 cancelled, 15 no microphone found at startup. */
export class VoiceCaptureProtocol {
  private readonly header = Buffer.alloc(5);
  private headerUsed = 0;
  private payload?: Buffer;
  private payloadUsed = 0;
  private type = 0;
  private ready = false;
  private released = false;
  private capped = false;
  private cancelling = false;
  get isReleased(): boolean { return !this.failed && this.released; }
  cancelAudio(): void { this.cancelling = true; this.pcm?.fill(0); if (this.type === 2) this.payload?.fill(0); }
  get isReady(): boolean { return this.ready; }
  get isCapped(): boolean { return this.capped; }
  private failed = false;
  private readonly pcm?: Buffer;
  private readonly maxBytes: number;
  private used = 0;

  constructor(private readonly sessionId: string, maxSamples: number, private readonly sink?: (pcm: Buffer) => void) {
    if (!Number.isSafeInteger(maxSamples) || maxSamples < 1 || maxSamples > VOICE_MAX_PCM / 2) throw new Error('Invalid voice cap');
    this.maxBytes = maxSamples * 2;
    if (!sink) this.pcm = Buffer.alloc(this.maxBytes);
  }

  push(chunk: Buffer): void {
    if (this.failed) throw new Error('Invalid voice frame');
    try {
      let offset = 0;
      while (offset < chunk.length) {
        if (this.released) throw new Error('Late voice frame');
        if (!this.payload) {
          const n = Math.min(5 - this.headerUsed, chunk.length - offset);
          chunk.copy(this.header, this.headerUsed, offset, offset + n);
          this.headerUsed += n; offset += n;
          if (this.headerUsed < 5) continue;
          this.type = this.header[0];
          const length = this.header.readUInt32LE(1);
          if (length > MAX_FRAME || (this.capped && this.type !== 3) || (this.type === 1 && (this.ready || length !== Buffer.byteLength(this.sessionId)))
            || (this.type === 2 && (!this.ready || this.capped || !length || length % 2 || this.used + length > this.maxBytes))
            || (this.type === 3 && ((!this.ready && !this.cancelling) || length !== 0))
            || (this.type === 7 && (!this.ready || this.capped || length !== 0))
            || ![1, 2, 3, 7].includes(this.type)) throw new Error('Invalid voice frame');
          this.payload = Buffer.alloc(length);
          this.payloadUsed = 0;
        }
        const n = Math.min(this.payload.length - this.payloadUsed, chunk.length - offset);
        if (!this.cancelling || this.type !== 2) chunk.copy(this.payload, this.payloadUsed, offset, offset + n);
        this.payloadUsed += n; offset += n;
        if (this.payloadUsed !== this.payload.length) continue;
        if (this.type === 1) {
          if (this.payload.toString('utf8') !== this.sessionId) throw new Error('Wrong voice session');
          this.ready = true;
        } else if (this.type === 2) {
          if (!this.cancelling) {
            if (this.sink) this.sink(this.payload);
            else if (this.pcm) this.payload.copy(this.pcm, this.used);
          }
          this.used += this.payload.length;
        } else if (this.type === 7) this.capped = true; else this.released = true;
        this.payload.fill(0); this.payload = undefined; this.headerUsed = 0;
      }
    } catch (error) { this.discard(); throw error; }
  }

  finish(): { wav: Buffer; samples: number } {
    try {
      if (!this.pcm || !this.used || !this.complete()) throw new Error('Incomplete voice capture');
      return { wav: pcmToVoiceWav(this.pcm.subarray(0, this.used)), samples: this.used / 2 };
    } finally { this.discard(); }
  }

  finishStream(): { samples: number } {
    try {
      if (!this.sink || !this.complete()) throw new Error('Incomplete voice capture');
      return { samples: this.used / 2 };
    } finally { this.discard(); }
  }

  private complete(): boolean {
    return !this.cancelling && !this.failed && this.released && !this.headerUsed && !this.payload;
  }

  discard(): void {
    this.failed = true;
    this.header.fill(0);
    this.pcm?.fill(0); this.payload?.fill(0); this.payload = undefined;
  }
}

/** Fixed private controls for the pipe adapter. Session-bound and content-free. */
export function voiceControlFrame(command: 'stop' | 'cancel' | 'lease', sessionId: string): Buffer {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(sessionId)) throw new Error('Invalid voice session');
  const frame = Buffer.alloc(41);
  frame[0] = { stop: 4, cancel: 5, lease: 6 }[command];
  frame.writeUInt32LE(36, 1); frame.write(sessionId, 5, 'ascii');
  return frame;
}
