import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DARWIN_VOICE_MANIFEST, DARWIN_VOICE_PIN, VOICE_REQUIRED, VOICE_MANIFEST, VOICE_PIN, VOICE_RUNNER, verifyVoiceFile, voiceMembership } from './voice-native-package.mjs';

// Portable proof of the membership predicate shared by staged and archive
// validation. The full package fixtures exercise the real boundaries separately.
describe('native voice package membership', () => {
  it('requires exactly the universal recorder payload', () => {
    expect(VOICE_REQUIRED).toEqual([VOICE_RUNNER, VOICE_MANIFEST, VOICE_PIN.path, DARWIN_VOICE_MANIFEST, DARWIN_VOICE_PIN.path]);
    expect(() => voiceMembership(VOICE_REQUIRED)).not.toThrow();
    for (const file of VOICE_REQUIRED) expect(() => voiceMembership(VOICE_REQUIRED.filter(x => x !== file))).toThrow('Missing voice entry');
  });
  it('requires the real Apple Silicon artifact pin before staging', () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    expect(() => verifyVoiceFile(root, DARWIN_VOICE_PIN.path)).not.toThrow();
    expect(() => verifyVoiceFile(root, DARWIN_VOICE_MANIFEST)).not.toThrow();
  });
  it('rejects extra voice payloads and case aliases', () => {
    expect(() => voiceMembership([...VOICE_REQUIRED, 'resources/voice/win32-x64/extra.node'])).toThrow('Unexpected voice entry');
    for (const file of VOICE_REQUIRED) {
      expect(() => voiceMembership([...VOICE_REQUIRED, file])).toThrow('Unexpected voice entry');
      expect(() => voiceMembership([file.toUpperCase()])).toThrow('Unexpected voice entry');
    }
  });
});
