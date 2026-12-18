import { readFileSync } from 'node:fs';
import { VOICE_RUNNER, expectedVoiceRunner } from './voice-native-package.mjs';

export function voiceFixtureBytes(file) {
  if (file === VOICE_RUNNER) return expectedVoiceRunner();
  return readFileSync(new URL('../' + file, import.meta.url));
}
