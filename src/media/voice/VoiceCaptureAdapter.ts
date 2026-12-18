export const VOICE_UNSUPPORTED = 'Voice input is not supported on this platform yet.';
export const VOICE_PERMISSION_TIMEOUT_MS = 120_000;
export type VoiceAvailability = { supported: true } | { supported: false; reason: string };
export class VoiceCaptureError extends Error {
  constructor(readonly code: 'permission-denied' | 'no-microphone' | 'device-unavailable' | 'device-lost' | 'protocol-invalid' | 'release-unconfirmed' | 'cancelled') {
    super(code);
  }
}
export interface VoiceCaptureSpec {
  sessionId: string;
  maxSamples: number;
  maxBytes: number;
  maxMs: number;
  signal: AbortSignal;
}
export interface VoiceCaptureSession<Result = { wav: Buffer; samples: number }> {
  /** Resolves only after device release and complete finalization. */
  stop(): Promise<Result>;
  /** Idempotent; remains pending while the exact owner is still observable. */
  cancel(): Promise<void>;
}
export interface VoiceCaptureEvents {
  ready(): void;
  ended(reason: 'cap' | 'device-lost' | 'permission-denied' | 'failed'): void;
}
export interface VoiceStreamCaptureEvents extends VoiceCaptureEvents {
  /** Synchronous, borrowed PCM16 LE; consume or copy before returning. May precede the ready notification. */
  pcm(payload: Buffer): void;
}
export type VoiceStreamCaptureSession = VoiceCaptureSession<{ samples: number }>;

export interface VoiceCaptureAdapter {
  readonly permissionDeniedMessage?: string;
  availability(): Promise<VoiceAvailability>;
  /** Settle OS permission without opening a microphone. */
  authorizeStream?(signal: AbortSignal): Promise<void>;
  /** Re-observe only the outstanding owner of this session; never acquire. */
  reobserveRelease?(sessionId: string): void;
  /** Reject only after release, or reject with VoiceCaptureError('release-unconfirmed'). */
  start(spec: VoiceCaptureSpec, events: VoiceCaptureEvents): Promise<VoiceCaptureSession>;
  /** Present only on stream-capable adapters. Stop succeeds with zero or more samples, no WAV. */
  startStream?(spec: VoiceCaptureSpec, events: VoiceStreamCaptureEvents): Promise<VoiceStreamCaptureSession>;
}
