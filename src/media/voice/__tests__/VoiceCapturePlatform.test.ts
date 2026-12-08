import { NativeVoiceCapture } from '../platform/win32-x64/NativeVoiceCapture';
import { describe, expect, it } from 'vitest';
import { createVoiceCaptureAdapter, createPlatformVoiceCaptureAdapter } from '../platform/VoiceCapturePlatform';

describe('Voice capture factory', () => {
  it('selects only local Windows x64 with an explicit installation root', async () => {
    expect(createPlatformVoiceCaptureAdapter('win32', 'x64', true, 'fixture')).toBeInstanceOf(NativeVoiceCapture);
    for (const [platform, arch, local] of [['linux', 'x64', true], ['darwin', 'arm64', true], ['win32', 'arm64', true], ['win32', 'x64', false]] as const) {
      const adapter = createPlatformVoiceCaptureAdapter(platform, arch, local, 'fixture');
      expect(adapter).not.toBeInstanceOf(NativeVoiceCapture);
      expect(await adapter.availability()).toMatchObject({ supported: false, reason: expect.stringContaining(local ? 'not supported' : 'local desktop') });
    }
  });
  it.each(['win32', 'darwin', 'linux', 'freebsd'] as const)('keeps %s unsupported without a qualified adapter', async platform => {
    for (const local of [true, false]) {
      const adapter = createVoiceCaptureAdapter(platform, 'x64', local, 'fixture');
      expect(adapter).not.toBeInstanceOf(NativeVoiceCapture);
      expect(await adapter.availability()).toMatchObject({ supported: false, reason: expect.any(String) });
      await expect(adapter.start({ sessionId: 'test', maxBytes: 2, maxSamples: 1, maxMs: 1,
        signal: new AbortController().signal }, { ready() {}, ended() {} })).rejects.toThrow();
    }
  });
});
