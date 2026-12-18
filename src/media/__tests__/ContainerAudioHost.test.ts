/**
 * v0.9.111 (slice D): container recordings are read in a one-shot worker. These run a BUNDLED worker over real
 * fixtures, built here as the package builds it, so the suite needs no earlier `node esbuild.config.mjs`.
 */
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContainerAudioHostError, inspectContainerRecording, splitContainerRecording } from '../ContainerAudioHost';

let buildRoot = '';
let bundled = '';
beforeAll(async () => {
  buildRoot = await mkdtemp(path.join(tmpdir(), 'unode-container-audio-worker-'));
  bundled = path.join(buildRoot, 'ContainerAudioWorker.cjs');
  await build({ entryPoints: [path.resolve('src', 'media', 'ContainerAudioWorker.ts')], outfile: bundled, bundle: true,
    platform: 'node', format: 'cjs', logLevel: 'silent' });
});
afterAll(async () => { if (buildRoot) await rm(buildRoot, { recursive: true, force: true }); });
const fixture = (name: string) => readFileSync(path.join(__dirname, 'fixtures', 'audio', name));

describe('the bundled container audio worker', () => {
  it('inspects and splits a recording, returning same-container parts', async () => {
    const bytes = fixture('speech-opus.ogg');
    expect(await inspectContainerRecording(bytes, { workerScript: bundled })).toMatchObject({ format: 'ogg', codec: 'opus', upload: { mime: 'audio/ogg' } });
    const parts = await splitContainerRecording(bytes, { partSeconds: 5, prerollSeconds: 0.3, maxPartBytes: 25_000_000 }, { workerScript: bundled });
    expect(parts.length).toBeGreaterThanOrEqual(3);
    expect(parts.every(part => Buffer.isBuffer(part.bytes) && part.bytes.subarray(0, 4).toString('latin1') === 'OggS')).toBe(true);
    expect(parts[0].startSeconds).toBe(0);
  });

  it('answers undefined for WAV and MP3 bytes, and refuses a damaged container', async () => {
    expect(await inspectContainerRecording(fixture('speech-mp3.mpga'), { workerScript: bundled })).toBeUndefined();
    const damaged = fixture('speech.flac').subarray(0, 120);
    await expect(splitContainerRecording(damaged, { partSeconds: 5, prerollSeconds: 0.3, maxPartBytes: 25_000_000 }, { workerScript: bundled }))
      .rejects.toBeInstanceOf(ContainerAudioHostError);
  });

  it('stops after a stall without a heartbeat, and on cancel', async () => {
    const bytes = fixture('speech-vorbis.ogg');
    // A stall with no heartbeat ends it (the stall period is 15 s in use; 1 ms here, before the first heartbeat).
    await expect(splitContainerRecording(bytes, { partSeconds: 1, prerollSeconds: 0.3, maxPartBytes: 25_000_000 }, { workerScript: bundled, stallMs: 1 }))
      .rejects.toMatchObject({ code: 'timeout' });
    const controller = new AbortController(); controller.abort();
    await expect(inspectContainerRecording(bytes, { workerScript: bundled, signal: controller.signal })).rejects.toMatchObject({ code: 'cancelled' });
  });

  // Codex's audit of 9d087c22, F2-R and F4, through the bundled worker.
  it('refuses a FLAC with a cut last frame and accepts one with an unknown sample count', async () => {
    const flac = fixture('speech.flac');
    await expect(splitContainerRecording(flac.subarray(0, flac.length - 2), { partSeconds: 240, prerollSeconds: 0.3, maxPartBytes: 25_000_000 }, { workerScript: bundled }))
      .rejects.toMatchObject({ code: 'damaged' });
    const unknown = Buffer.from(flac); unknown[21] &= 0xf0; unknown.fill(0, 22, 26);
    expect(await inspectContainerRecording(unknown, { workerScript: bundled })).toMatchObject({ format: 'flac' });
  });

  it('is not cut off while its heartbeat shows progress', async () => {
    // A stall period shorter than the work but longer than the heartbeat interval: the heartbeat keeps it alive.
    const parts = await splitContainerRecording(fixture('speech.flac'), { partSeconds: 1, prerollSeconds: 0.3, maxPartBytes: 25_000_000 },
      { workerScript: bundled, stallMs: 5_000 });
    expect(parts.length).toBeGreaterThan(10);
  });
});
