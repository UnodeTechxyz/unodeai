import { BUILTIN_UNODE_ENDPOINT } from '../../../routes/BuiltinUnodeEndpoint';
import { osDictationHint } from '../platform/OsDictationPlatform';
import { DarwinVoiceCapture } from '../platform/darwin-arm64/DarwinVoiceCapture';
import { NativeVoiceCapture } from '../platform/win32-x64/NativeVoiceCapture';
import { describe, expect, it } from 'vitest';
import { createVoiceCaptureAdapter, createPlatformVoiceCaptureAdapter, VOICE_INPUT_ENABLED } from '../platform/VoiceCapturePlatform';

it('OS voice typing only supplies the local Windows hint', () => {
  expect(osDictationHint('win32', true)).toEqual({ supported: true, message: 'Press Win+H to dictate' });
  for (const [platform, local] of [['win32', false], ['darwin', true], ['linux', true]] as const) expect(osDictationHint(platform, local)).toMatchObject({ supported: false });
});

describe('Voice capture factory', () => {
  it('selects only local Windows x64 with an explicit installation root', async () => {
    expect(createPlatformVoiceCaptureAdapter('win32', 'x64', true, 'fixture')).toBeInstanceOf(NativeVoiceCapture);
    for (const [platform, arch, local] of [['linux', 'x64', true], ['win32', 'arm64', true], ['win32', 'x64', false]] as const) {
      const adapter = createPlatformVoiceCaptureAdapter(platform, arch, local, 'fixture');
      expect(adapter).not.toBeInstanceOf(NativeVoiceCapture);
      expect(await adapter.availability()).toMatchObject({ supported: false, reason: expect.stringContaining(local ? 'not supported' : 'local desktop') });
    }
  });
  it('selects the Darwin recorder only on a local native Apple Silicon editor', async () => {
    expect(createPlatformVoiceCaptureAdapter('darwin', 'arm64', true, 'fixture')).toBeInstanceOf(DarwinVoiceCapture);
    const remote = createPlatformVoiceCaptureAdapter('darwin', 'arm64', false, 'fixture');
    expect(remote).not.toBeInstanceOf(DarwinVoiceCapture);
    expect(await remote.availability()).toMatchObject({ supported: false, reason: expect.stringContaining('local desktop') });
  });
  it('enables dictation in the production profile', () => {
    expect(BUILTIN_UNODE_ENDPOINT.kind).toBe('production');
    expect(VOICE_INPUT_ENABLED).toBe(true);
    expect(createVoiceCaptureAdapter('win32', 'x64', true, 'fixture')).toBeInstanceOf(NativeVoiceCapture);
  });

  it('refuses unsupported release capture before starting', async () => {
    const unsupported = [
      ['linux', 'x64', true, 'fixture'],
      ['darwin', 'x64', true, 'fixture'],
      ['freebsd', 'x64', true, 'fixture'],
      ['win32', 'arm64', true, 'fixture'],
      ['win32', 'ia32', true, 'fixture'],
      ['win32', 'x64', false, 'fixture'],
      ['win32', 'x64', true, undefined],
    ] as const;
    for (const [platform, arch, local, root] of unsupported) {
      const adapter = createVoiceCaptureAdapter(platform, arch, local, root);
      expect(adapter).not.toBeInstanceOf(NativeVoiceCapture);
      const reason = local ? 'not supported' : 'local desktop';
      expect(await adapter.availability()).toEqual({ supported: false, reason: expect.stringContaining(reason) });
      await expect(adapter.start({ sessionId: 'test', maxBytes: 2, maxSamples: 1, maxMs: 1,
        signal: new AbortController().signal }, { ready() {}, ended() {} })).rejects.toThrow(reason);
    }
  });
});
