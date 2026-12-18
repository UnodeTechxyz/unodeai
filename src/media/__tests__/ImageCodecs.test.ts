import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { ImageDecodeFailure } from '../../office/PngDecode';
import { checkGifStructure, decodeGifFirstFrame, decodeStaticWebp, gifHeader, webpHeader } from '../ImageCodecs';

const fixture = (name: string) => new Uint8Array(readFileSync(join(__dirname, 'fixtures', name)));
const BUDGET = 64 * 1024 * 1024;
const pixel = (image: { width: number; rgba: Uint8Array }, x: number, y: number) =>
  Array.from(image.rgba.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 4));
const near = (actual: number[], expected: number[], tolerance = 6) =>
  expect(actual.every((value, i) => Math.abs(value - expected[i]) <= tolerance), `${actual} ~ ${expected}`).toBe(true);
const code = async (promise: Promise<unknown>) => promise.then(() => 'decoded', (error) => error instanceof ImageDecodeFailure ? error.code : String(error));

let wasm: WebAssembly.Module;
beforeAll(async () => {
  // The development copy of the pinned decoder; the packaged path is checked by scripts/check-image-decoders.mjs.
  wasm = await WebAssembly.compile(readFileSync(join(__dirname, '..', '..', '..', 'node_modules', '@jsquash', 'webp', 'codec', 'dec', 'webp_dec.wasm')));
});

describe('WebP headers are read before any pixel is decoded', () => {
  it('reads VP8, VP8L and VP8X sizes and the animation flag', () => {
    expect(webpHeader(fixture('plain-lossy.webp'))).toEqual({ format: 'webp', width: 4, height: 4, animated: false });
    expect(webpHeader(fixture('plain-lossless.webp'))).toEqual({ format: 'webp', width: 4, height: 2, animated: false });
    expect(webpHeader(fixture('static-lossless.webp'))).toEqual({ format: 'webp', width: 3, height: 2, animated: false });
    expect(webpHeader(fixture('animated.webp'))).toEqual({ format: 'webp', width: 3, height: 2, animated: true });
  });
  it('refuses what is not a WebP container', () => {
    expect(() => webpHeader(fixture('two-frame-red-blue.gif'))).toThrow(ImageDecodeFailure);
    expect(() => webpHeader(fixture('plain-lossy.webp').subarray(0, 20))).toThrow(ImageDecodeFailure);
  });
});

describe('static WebP decoding with the pinned libwebp decoder', () => {
  it('decodes lossless and lossy pixels', async () => {
    const lossless = await decodeStaticWebp(fixture('plain-lossless.webp'), wasm, BUDGET);
    expect([lossless.width, lossless.height]).toEqual([4, 2]);
    expect(pixel(lossless, 0, 0)).toEqual([255, 0, 0, 255]);
    expect(pixel(lossless, 3, 1)).toEqual([0, 0, 255, 255]);
    const lossy = await decodeStaticWebp(fixture('plain-lossy.webp'), wasm, BUDGET);
    near(pixel(lossy, 0, 0), [255, 0, 0, 255], 40);
    const canvas = await decodeStaticWebp(fixture('static-lossless.webp'), wasm, BUDGET);
    expect([pixel(canvas, 2, 0), pixel(canvas, 0, 1)]).toEqual([[255, 0, 0, 255], [0, 0, 255, 255]]);
  });
  it('keeps transparency', async () => {
    const alpha = await decodeStaticWebp(fixture('static-alpha.webp'), wasm, BUDGET);
    const [, green, , a] = pixel(alpha, 1, 1);
    expect(a).toBeGreaterThan(100); expect(a).toBeLessThan(160); expect(green).toBeGreaterThan(200);
  });
  it('refuses an animated WebP as unsupported, a broken one as invalid, and a canvas over the budget before decoding', async () => {
    expect(await code(decodeStaticWebp(fixture('animated.webp'), wasm, BUDGET))).toBe('unsupported-image');
    // The lossless data cut short, with the RIFF and chunk sizes rewritten to match: the header reads, the decode fails.
    const whole = fixture('plain-lossless.webp'); const cut = whole.slice(0, 32);
    const view = new DataView(cut.buffer); view.setUint32(4, cut.length - 8, true); view.setUint32(16, cut.length - 20, true);
    expect(webpHeader(cut)).toMatchObject({ width: 4, height: 2 });
    expect(await code(decodeStaticWebp(cut, wasm, BUDGET))).toBe('invalid-image');
    expect(await code(decodeStaticWebp(fixture('plain-lossless.webp'), wasm, 4 * 2 * 4 - 1))).toBe('out-of-memory');
  });
});

describe('GIF: the first image frame on the logical screen', () => {
  it('reads the screen size from the header', () => {
    expect(gifHeader(fixture('partial-transparent.gif'))).toEqual({ format: 'gif', width: 3, height: 2 });
    expect(() => gifHeader(fixture('plain-lossy.webp'))).toThrow(ImageDecodeFailure);
  });
  it('takes the first of two frames and counts both', async () => {
    const first = await decodeGifFirstFrame(fixture('two-frame-red-blue.gif'), BUDGET);
    expect(first.imageFrames).toBe(2);
    expect([pixel(first, 0, 0), pixel(first, 1, 1)]).toEqual([[255, 0, 0, 255], [255, 0, 0, 255]]);
  });
  it('places a partial frame at its offset and leaves transparent pixels and the rest of the screen transparent', async () => {
    const image = await decodeGifFirstFrame(fixture('partial-transparent.gif'), BUDGET);
    expect([image.width, image.height]).toEqual([3, 2]);
    expect(pixel(image, 1, 0)).toEqual([0, 255, 0, 255]);
    expect(pixel(image, 1, 1)[3]).toBe(0);
    expect(pixel(image, 0, 0)[3]).toBe(0);
    expect(pixel(image, 2, 1)[3]).toBe(0);
  });
  it('puts an interlaced frame\'s rows back in order', async () => {
    const image = await decodeGifFirstFrame(fixture('interlaced.gif'), BUDGET);
    expect([0, 1, 2, 3, 4].map((y) => pixel(image, 0, y))).toEqual([
      [255, 0, 0, 255], [0, 0, 255, 255], [0, 255, 0, 255], [255, 255, 255, 255], [255, 0, 0, 255]]);
  });
  it('walks the block structure to the trailer and counts image frames', () => {
    expect(checkGifStructure(fixture('two-frame-red-blue.gif'), BUDGET)).toBe(2);
    expect(checkGifStructure(fixture('interlaced.gif'), BUDGET)).toBe(1);
    expect(() => checkGifStructure(fixture('truncated.gif'), BUDGET)).toThrow(ImageDecodeFailure);
  });
  it('refuses complete blocks whose LZW codes cannot be, or that end before the frame is filled', async () => {
    const good = fixture('two-frame-red-blue.gif');
    // The first frame's data starts after the 6+7 header, the 4-colour table, the 8-byte graphic control extension,
    // the 10-byte image descriptor and its minimum code size byte; its first data byte follows the sub-block length.
    const firstData = 13 + 12 + 8 + 10 + 1 + 1;
    const impossible = Uint8Array.from(good); impossible[firstData] = 0xff; impossible[firstData + 1] = 0xff;
    expect(await code(decodeGifFirstFrame(impossible, BUDGET))).toBe('invalid-image');
    const ended = Uint8Array.from(good); ended[firstData] = 0x2c; // clear (4), then the end code (5) at once: 4 | 5 << 3
    expect(await code(decodeGifFirstFrame(ended, BUDGET))).toBe('invalid-image');
  });
  // Codex's audit of 89b2c674: F1 a first frame larger than its screen, F2 an index with no colour, N1 a bad code
  // after the frame's pixels; data with no end code after a complete frame is accepted.
  it('refuses a first frame outside its screen before decompressing it, whatever the budget', async () => {
    expect(await code(decodeGifFirstFrame(fixture('frame-over-budget.gif'), 4))).toBe('invalid-image');
    expect(await code(decodeGifFirstFrame(fixture('frame-over-budget.gif'), BUDGET))).toBe('invalid-image');
  });
  it("refuses a colour index the frame's colour table does not hold, and keeps a valid transparent index", async () => {
    expect(await code(decodeGifFirstFrame(fixture('undefined-palette-index.gif'), BUDGET))).toBe('invalid-image');
    expect(pixel(await decodeGifFirstFrame(fixture('partial-transparent.gif'), BUDGET), 1, 1)[3]).toBe(0);
  });
  it('checks every LZW code to the end code, and accepts data that ends without one after a complete frame', async () => {
    expect(await code(decodeGifFirstFrame(fixture('bad-lzw-after-pixels.gif'), BUDGET))).toBe('invalid-image');
    const noEnd = await decodeGifFirstFrame(fixture('missing-lzw-end.gif'), BUDGET);
    expect(pixel(noEnd, 1, 1)).toEqual([255, 0, 0, 255]);
  });
  it('refuses truncated image data and a screen over the budget', async () => {
    expect(await code(decodeGifFirstFrame(fixture('truncated.gif'), BUDGET))).toBe('invalid-image');
    expect(await code(decodeGifFirstFrame(fixture('two-frame-red-blue.gif'), 15))).toBe('out-of-memory');
  });
});
