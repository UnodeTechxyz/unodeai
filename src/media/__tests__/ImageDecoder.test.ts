import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ImageDecodeError, decodeImage, imageDecodeWorkerScript, webpDecoderModule, WEBP_DECODER_WASM_SHA256 } from '../ImageDecoder';
import { createHash } from 'node:crypto';

// Through the real one-shot worker (out/media/ImageDecodeWorker.js from `npm run compile`), with the development
// copy of the pinned decoder. scripts/check-image-decoders.mjs runs the packaged worker and WASM file the same way.
const DEV_WASM = join(__dirname, '..', '..', '..', 'node_modules', '@jsquash', 'webp', 'codec', 'dec', 'webp_dec.wasm');
const fixture = (name: string) => new Uint8Array(readFileSync(join(__dirname, 'fixtures', name)));
const options = { memoryBudget: 64 * 1024 * 1024, wasmFile: DEV_WASM };
const failure = (promise: Promise<unknown>) => promise.then(() => 'decoded', (error) => error instanceof ImageDecodeError ? error.code : String(error));
const scratch = mkdtempSync(join(tmpdir(), 'unode-image-decoder-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe('decoding in the one-shot image worker', () => {
  it('has a worker script and the pinned decoder file', () => {
    expect(imageDecodeWorkerScript()).toBeDefined();
    expect(createHash('sha256').update(readFileSync(DEV_WASM)).digest('hex')).toBe(WEBP_DECODER_WASM_SHA256);
  });

  it('decodes a static WebP and a GIF\'s first frame', async () => {
    const webp = await decodeImage('webp', fixture('plain-lossless.webp'), options);
    expect([webp.width, webp.height, ...webp.rgba.subarray(0, 4)]).toEqual([4, 2, 255, 0, 0, 255]);
    const gif = await decodeImage('gif', fixture('two-frame-red-blue.gif'), options);
    expect([gif.width, gif.height, gif.imageFrames, ...gif.rgba.subarray(0, 4)]).toEqual([2, 2, 2, 255, 0, 0, 255]);
  });

  it('passes on the worker\'s refusals', async () => {
    expect(await failure(decodeImage('webp', fixture('animated.webp'), options))).toBe('unsupported-image');
    expect(await failure(decodeImage('gif', fixture('truncated.gif'), options))).toBe('invalid-image');
    expect(await failure(decodeImage('gif', fixture('two-frame-red-blue.gif'), { ...options, memoryBudget: 8 }))).toBe('out-of-memory');
  });

  it("refuses Codex's damaged GIFs through the real worker (audit of 89b2c674: F1, F2, N1)", async () => {
    expect(await failure(decodeImage('gif', fixture('frame-over-budget.gif'), { ...options, memoryBudget: 4 }))).toBe('invalid-image');
    expect(await failure(decodeImage('gif', fixture('undefined-palette-index.gif'), options))).toBe('invalid-image');
    expect(await failure(decodeImage('gif', fixture('bad-lzw-after-pixels.gif'), options))).toBe('invalid-image');
  });

  it('never compiles a decoder file whose bytes are not the pinned ones', async () => {
    const forged = join(scratch, 'webp_dec.wasm');
    const bytes = readFileSync(DEV_WASM); bytes[bytes.length - 1] ^= 1; writeFileSync(forged, bytes);
    expect(await failure(webpDecoderModule(forged))).toBe('decoder-unavailable');
    expect(await failure(decodeImage('webp', fixture('plain-lossless.webp'), { ...options, wasmFile: forged }))).toBe('decoder-unavailable');
    expect(await failure(webpDecoderModule(join(scratch, 'missing.wasm')))).toMatch(/ENOENT|decoder-unavailable/);
  });

  it('stops the worker at its time limit and on cancel', async () => {
    expect(await failure(decodeImage('gif', fixture('two-frame-red-blue.gif'), { ...options, timeoutMs: 1 }))).toBe('decode-timeout');
    const controller = new AbortController(); controller.abort();
    expect(await failure(decodeImage('gif', fixture('two-frame-red-blue.gif'), { ...options, signal: controller.signal }))).toBe('cancelled');
  });
});
