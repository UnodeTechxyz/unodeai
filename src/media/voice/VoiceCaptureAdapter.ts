export const VOICE_UNSUPPORTED = 'Voice input is not supported on this platform yet.';
export type VoiceAvailability = { supported: true } | { supported: false; reason: string };
export class VoiceCaptureError extends Error {
  constructor(readonly code: 'permission-denied' | 'device-unavailable' | 'device-lost' | 'protocol-invalid' | 'release-unconfirmed' | 'cancelled') {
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
export interface VoiceCaptureSession {
  /** Resolves only after device release and complete finalization. */
  stop(): Promise<{ wav: Buffer; samples: number }>;
  /** Idempotent; remains pending while the exact owner is still observable. */
  cancel(): Promise<void>;
}
export interface VoiceCaptureAdapter {
  availability(): Promise<VoiceAvailability>;
  /** Re-observe only the outstanding owner of this session; never acquire. */
  reobserveRelease?(sessionId: string): void;
  /** Reject only after release, or reject with VoiceCaptureError('release-unconfirmed'). */
  start(spec: VoiceCaptureSpec, events: {
    ready(): void;
    ended(reason: 'cap' | 'device-lost' | 'permission-denied' | 'failed'): void;
  }): Promise<VoiceCaptureSession>;
}
