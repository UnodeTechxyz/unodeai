import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import UPNG from '@pdf-lib/upng';
import { admitStaticOriginal, describeAttachedImage } from '../ContentAdmission';
import { crc32 } from '../../office/PngDecode';
import { deflateSync } from 'node:zlib';
import { PRESENTATION_JPEG } from '../../backend/__tests__/jpegImageFixtures';

const REPO = join(__dirname, '..', '..', '..');
const media = (name: string) => new Uint8Array(readFileSync(join(REPO, 'src', 'media', '__tests__', 'fixtures', name)));
const DECODER = { wasmFile: join(REPO, 'node_modules', '@jsquash', 'webp', 'codec', 'dec', 'webp_dec.wasm') };
const BUDGET = 64 * 1024 * 1024;
const png = (width = 3, height = 2) => new Uint8Array(UPNG.encode([new Uint8Array(width * height * 4).fill(200).buffer], width, height, 0));

/** The same PNG with an acTL chunk inserted after IHDR, as an animated PNG declares itself. */
function withAnimationControl(bytes: Uint8Array): Uint8Array {
  const view = Buffer.from(bytes);
  const ihdrEnd = 8 + 12 + 13;
  const body = Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]);
  const head = Buffer.alloc(8); head.writeUInt32BE(body.length, 0); head.write('acTL', 4, 'latin1');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return new Uint8Array(Buffer.concat([view.subarray(0, ihdrEnd), head, body, crc, view.subarray(ihdrEnd)]));
}

/** A truecolour-with-alpha PNG written chunk by chunk, so its IHDR is known (colour type 6, depth 8, no palette). */
function rgbaPng(width: number, height: number): Uint8Array {
  const chunk = (type: string, body: Buffer) => {
    const head = Buffer.alloc(8); head.writeUInt32BE(body.length, 0); head.write(type, 4, 'latin1');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(height * (1 + width * 4), 90);
  for (let y = 0; y < height; y++) raw[y * (1 + width * 4)] = 0;
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

describe('admitStaticOriginal: a static original after a structure check only', () => {
  it('keeps a PNG, a JPEG and a static WebP as their own originals, not locally decoded', async () => {
    const pngBytes = png();
    const admittedPng = await admitStaticOriginal(pngBytes, { memoryBudget: BUDGET });
    expect(admittedPng).toMatchObject({ kind: 'image', format: 'png', width: 3, height: 2, representation: { kind: 'original', mimeType: 'image/png', locallyDecoded: false } });
    const jpeg = await admitStaticOriginal(new Uint8Array(PRESENTATION_JPEG), { memoryBudget: BUDGET });
    expect(jpeg).toMatchObject({ kind: 'image', format: 'jpeg', representation: { kind: 'original', mimeType: 'image/jpeg', locallyDecoded: false } });
    const webp = await admitStaticOriginal(media('plain-lossless.webp'), { memoryBudget: BUDGET, decoder: DECODER });
    expect(webp).toMatchObject({ kind: 'image', format: 'webp', width: 4, height: 2, representation: { kind: 'original', mimeType: 'image/webp', locallyDecoded: false } });
  });

  it('still takes a GIF\'s first frame, decoded', async () => {
    const gif = await admitStaticOriginal(media('two-frame-red-blue.gif'), { memoryBudget: BUDGET, decoder: DECODER });
    expect(gif).toMatchObject({ kind: 'image', format: 'gif', imageFrames: 2, representation: { kind: 'derived-png', locallyDecoded: true } });
  });

  // Codex's audit of 7802649d, F3: valid signature, IHDR and IEND but no image data is not a PNG image.
  it('refuses a PNG with no image data, a palette PNG without a palette, and an IHDR with an impossible depth', async () => {
    const whole = Buffer.from(rgbaPng(2, 2));
    const ihdrEnd = 8 + 12 + 13;
    const iend = whole.subarray(whole.length - 12);
    const noData = new Uint8Array(Buffer.concat([whole.subarray(0, ihdrEnd), iend]));
    expect(await admitStaticOriginal(new Uint8Array(whole), { memoryBudget: BUDGET })).toMatchObject({ kind: 'image', format: 'png' });
    expect(noData.length).toBe(45);
    expect(await admitStaticOriginal(noData, { memoryBudget: BUDGET })).toMatchObject({ kind: 'invalid' });
    expect(describeAttachedImage(noData, BUDGET)).toBe('image data damaged or incomplete; local preview unavailable');
    const rewriteIhdr = (depth: number, colour: number) => {
      const copy = Buffer.from(whole); copy[8 + 8 + 8] = depth; copy[8 + 8 + 9] = colour;
      copy.writeUInt32BE(crc32(copy.subarray(12, 12 + 4 + 13)), 8 + 8 + 13);
      return new Uint8Array(copy);
    };
    expect(await admitStaticOriginal(rewriteIhdr(8, 3), { memoryBudget: BUDGET })).toMatchObject({ kind: 'invalid' });
    expect(await admitStaticOriginal(rewriteIhdr(3, 6), { memoryBudget: BUDGET })).toMatchObject({ kind: 'invalid' });
  });

  it('refuses an animated PNG or WebP, and a PNG whose chunks do not check', async () => {
    expect(await admitStaticOriginal(withAnimationControl(png()), { memoryBudget: BUDGET })).toMatchObject({ kind: 'unsupported', reason: /animated/ });
    expect(await admitStaticOriginal(media('animated.webp'), { memoryBudget: BUDGET })).toMatchObject({ kind: 'unsupported', reason: /animated/ });
    const broken = png(); broken[30] ^= 0xff;
    expect(await admitStaticOriginal(broken, { memoryBudget: BUDGET })).toMatchObject({ kind: 'invalid' });
    expect(await admitStaticOriginal(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]), { memoryBudget: BUDGET })).toMatchObject({ kind: 'invalid' });
  });
});

describe('describeAttachedImage: the attachment entry states what read_image will make of an image', () => {
  it('names the kind and size from structure alone, and says when it will not be analysed', () => {
    expect(describeAttachedImage(png(), BUDGET)).toBe('static PNG 3x2');
    expect(describeAttachedImage(new Uint8Array(PRESENTATION_JPEG), BUDGET)).toMatch(/^JPEG \d+x\d+$/);
    expect(describeAttachedImage(media('plain-lossless.webp'), BUDGET)).toBe('static WebP 4x2');
    expect(describeAttachedImage(media('two-frame-red-blue.gif'), BUDGET)).toBe('animated GIF 2x2, 2 frames; local preview uses frame 1');
    expect(describeAttachedImage(media('animated.webp'), BUDGET)).toMatch(/^animated WebP .*local preview unavailable$/);
    expect(describeAttachedImage(withAnimationControl(png()), BUDGET)).toMatch(/^animated PNG .*local preview unavailable$/);
    expect(describeAttachedImage(media('truncated.gif'), BUDGET)).toBe('image data damaged or incomplete; local preview unavailable');
  });
});
