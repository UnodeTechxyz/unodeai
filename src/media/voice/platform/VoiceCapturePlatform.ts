import { DarwinVoiceCapture } from './darwin-arm64/DarwinVoiceCapture';
import { NativeVoiceCapture } from './win32-x64/NativeVoiceCapture';
import { VOICE_UNSUPPORTED, type VoiceCaptureAdapter } from '../VoiceCaptureAdapter';

// Build-wide switch for extension microphone capture.
export const VOICE_INPUT_ENABLED: boolean = true;
export const VOICE_RELEASE_DISABLED = 'Live dictation is unavailable in this build.';

/** Only supported local desktops with an explicit installation root. */
export function createVoiceCaptureAdapter(platform = process.platform, arch = process.arch, localDesktop = true, extensionRoot?: string): VoiceCaptureAdapter {
  if (!VOICE_INPUT_ENABLED) return unsupportedCapture(VOICE_RELEASE_DISABLED);
  return createPlatformVoiceCaptureAdapter(platform, arch, localDesktop, extensionRoot);
}

/** Platform selection, exercised directly by capture tests. */
export function createPlatformVoiceCaptureAdapter(platform: NodeJS.Platform, arch: string, localDesktop: boolean, extensionRoot?: string): VoiceCaptureAdapter {
  if (localDesktop && platform === 'win32' && arch === 'x64' && extensionRoot) return new NativeVoiceCapture(extensionRoot);
  if (localDesktop && platform === 'darwin' && arch === 'arm64' && extensionRoot) return new DarwinVoiceCapture(extensionRoot);
  const reason = !localDesktop ? 'Voice input requires a supported local desktop.'
    : platform === 'darwin' && arch !== 'arm64' ? 'Live dictation on macOS requires Apple Silicon and a native arm64 editor. This installation is not supported.'
    : VOICE_UNSUPPORTED;
  return unsupportedCapture(reason);
}

function unsupportedCapture(reason: string): VoiceCaptureAdapter {
  return {
    availability: async () => ({ supported: false, reason }),
    start: async () => { throw new Error(reason); },
  };
}
