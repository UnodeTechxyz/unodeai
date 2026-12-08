import { NativeVoiceCapture } from './win32-x64/NativeVoiceCapture';
import { VOICE_UNSUPPORTED, type VoiceCaptureAdapter } from '../VoiceCaptureAdapter';

// Owner decision 2026-12-07: no record-then-transcribe capture in v0.9.114.
// Keep the capture implementation dormant for the v0.9.115 gateway work.
export const VOICE_INPUT_ENABLED: boolean = false;
export const VOICE_RELEASE_DISABLED = 'Voice input is disabled in this release.';

/** Windows voice typing is supplied by the OS, never invoked by this extension. */
export function windowsVoiceTypingHint(platform = process.platform): string {
  return platform === 'win32' ? ' · Win+H to dictate' : '';
}

/** Only the explicitly installed local Windows x64 target; no configuration override. */
export function createVoiceCaptureAdapter(platform = process.platform, arch = process.arch, localDesktop = true, extensionRoot?: string): VoiceCaptureAdapter {
  if (!VOICE_INPUT_ENABLED) return unsupportedCapture(VOICE_RELEASE_DISABLED);
  return createPlatformVoiceCaptureAdapter(platform, arch, localDesktop, extensionRoot);
}

/** Dormant platform selection, exercised directly by capture tests. */
export function createPlatformVoiceCaptureAdapter(platform: NodeJS.Platform, arch: string, localDesktop: boolean, extensionRoot?: string): VoiceCaptureAdapter {
  if (localDesktop && platform === 'win32' && arch === 'x64' && extensionRoot) return new NativeVoiceCapture(extensionRoot);
  const reason = localDesktop ? VOICE_UNSUPPORTED : 'Voice input requires a supported local desktop.';
  return unsupportedCapture(reason);
}

function unsupportedCapture(reason: string): VoiceCaptureAdapter {
  return {
    availability: async () => ({ supported: false, reason }),
    start: async () => { throw new Error(reason); },
  };
}
