/**
 * v0.9.111 (Codex's audit of bfdd6d87, N1 and N2): a recording reader that cannot run is reported as such, not as a
 * changed recording. The tool describes all readable formats.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../ContainerAudioHost', async (original) => {
  const actual = await original<typeof import('../ContainerAudioHost')>();
  return { ...actual, inspectContainerRecording: vi.fn(async () => { throw new actual.ContainerAudioHostError('worker-unavailable'); }) };
});

const { captureAudioFile, checkRecording, TranscriptionInputError } = await import('../TranscriptionInput');
const { TRANSCRIBE_AUDIO_SPEC } = await import('../TranscriptionTool');

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

describe('a recording reader that cannot run', () => {
  it('is reported as unavailable through both entry points, never as a changed recording', async () => {
    const ogg = readFileSync(join(__dirname, 'fixtures', 'audio', 'speech-opus.ogg'));
    await expect(checkRecording(ogg, 25_000_000, 'speech.ogg')).rejects.toMatchObject({ code: 'audio-reader-unavailable' });
    const dir = await mkdtemp(join(tmpdir(), 'unode-reader-')); dirs.push(dir);
    await writeFile(join(dir, 'speech.ogg'), ogg);
    const capture = captureAudioFile(join(dir, 'speech.ogg'), 25_000_000, () => true, 'speech.ogg', 1_500);
    await expect(capture).rejects.toBeInstanceOf(TranscriptionInputError);
    await expect(capture).rejects.toMatchObject({ code: 'audio-reader-unavailable' });
  });
});

it('names readable formats without promising provider support', () => {
  const { description } = TRANSCRIBE_AUDIO_SPEC.function;
  expect(description).toContain('Readable formats are WAV, MP3, AAC in M4A/MP4, Opus in WebM or Ogg, Vorbis in Ogg, and FLAC.');
  expect(description).toContain('Report any format refusal for that file');
  expect(description).toContain('configured transcription model or chat model that accepts audio');
});
