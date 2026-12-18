import { expect, it, vi } from 'vitest';
import { VoiceCaptureProtocol } from '../src/media/voice/VoiceCaptureProtocol';
import { VoiceInputHost } from '../src/media/voice/VoiceInputHost';
import { createVoiceCaptureAdapter } from '../src/media/voice/platform/VoiceCapturePlatform';

it('voice capture accepts the exact PCM cap in batch and stream mode', () => {
  // Ready for session "s", two PCM samples, then Released.
  const recording = Buffer.from([
    1, 1, 0, 0, 0, 0x73,
    2, 4, 0, 0, 0, 1, 0, 2, 0,
    3, 0, 0, 0, 0,
  ]);
  const batch = new VoiceCaptureProtocol('s', 2);
  const sink = vi.fn();
  const stream = new VoiceCaptureProtocol('s', 2, sink);

  expect(() => batch.push(recording)).not.toThrow();
  expect(batch.finish().samples).toBe(2);
  expect(() => stream.push(recording)).not.toThrow();
  expect(stream.finishStream().samples).toBe(2);
  expect(sink).toHaveBeenCalledOnce();
});

it('live dictation availability refuses a remote host before preflight', async () => {
  const transcription = { livePreflight: vi.fn(), openLive: vi.fn() };
  const beginRequest = vi.fn();
  const host = new VoiceInputHost({
    capture: createVoiceCaptureAdapter('win32', 'x64', false, 'fixture'),
    streaming: { selection: () => 'unode-realtime', transcription },
    beginRequest,
  });

  expect(await host.availability('member')).toEqual({
    reason: 'Voice input requires a supported local desktop.',
  });
  expect(transcription.livePreflight).not.toHaveBeenCalled();
  expect(transcription.openLive).not.toHaveBeenCalled();
  expect(beginRequest).not.toHaveBeenCalled();
});
