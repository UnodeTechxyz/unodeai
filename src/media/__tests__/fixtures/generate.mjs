// Generates the image decoder fixtures in this folder (v0.9.111 slice 0). Run from the repository root:
//   node src/media/__tests__/fixtures/generate.mjs
// Static WebPs come from @napi-rs/canvas, the animated WebP and every GIF are written byte by byte here, so each
// fixture's pixels are known exactly. The outputs are committed; re-running must reproduce the same bytes for
// the hand-written files.
import { writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';

const here = dirname(fileURLToPath(import.meta.url));
const out = (name, bytes) => writeFileSync(join(here, name), Buffer.from(bytes));

// ---- GIF ------------------------------------------------------------------------------------------------------
const u16 = (n) => [n & 255, (n >> 8) & 255];
/** LZW image data with a clear code before every pixel, so the code table never grows: valid and exact. */
function lzw(indices, minCodeSize) {
  const clear = 1 << minCodeSize; const end = clear + 1; const width = minCodeSize + 1;
  const codes = []; for (const index of indices) codes.push(clear, index); codes.push(end);
  const bytes = []; let acc = 0; let bits = 0;
  for (const code of codes) { acc |= code << bits; bits += width; while (bits >= 8) { bytes.push(acc & 255); acc >>= 8; bits -= 8; } }
  if (bits > 0) bytes.push(acc & 255);
  const blocks = []; for (let i = 0; i < bytes.length; i += 255) { const part = bytes.slice(i, i + 255); blocks.push(part.length, ...part); }
  return [minCodeSize, ...blocks, 0];
}
function gif({ width, height, palette, frames, exactTable = false }) {
  // The colour table holds 2^(size+1) entries; the default pads small palettes to four.
  const size = Math.max(exactTable ? 0 : 1, Math.ceil(Math.log2(palette.length)) - 1);
  const entries = 1 << (size + 1);
  const table = []; for (let i = 0; i < entries; i++) table.push(...(palette[i] ?? [0, 0, 0]));
  const bytes = [...Buffer.from('GIF89a', 'latin1'), ...u16(width), ...u16(height), 0x80 | (7 << 4) | size, 0, 0, ...table];
  for (const frame of frames) {
    const transparent = frame.transparent !== undefined;
    bytes.push(0x21, 0xf9, 4, transparent ? 1 : 0, ...u16(10), transparent ? frame.transparent : 0, 0);
    bytes.push(0x2c, ...u16(frame.left ?? 0), ...u16(frame.top ?? 0), ...u16(frame.width), ...u16(frame.height), frame.interlaced ? 0x40 : 0);
    let indices = frame.indices;
    if (frame.interlaced) {
      const rows = []; for (let y = 0; y < frame.height; y++) rows.push(indices.slice(y * frame.width, (y + 1) * frame.width));
      const order = [];
      for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) for (let y = start; y < frame.height; y += step) order.push(y);
      indices = order.flatMap((y) => rows[y]);
    }
    bytes.push(...lzw(indices, Math.max(2, size + 1)));
  }
  bytes.push(0x3b);
  return bytes;
}
const RED = [255, 0, 0]; const BLUE = [0, 0, 255]; const GREEN = [0, 255, 0]; const WHITE = [255, 255, 255];
// Two full 2x2 frames, red then blue: the first frame is red.
out('two-frame-red-blue.gif', gif({ width: 2, height: 2, palette: [RED, BLUE], frames: [
  { width: 2, height: 2, indices: [0, 0, 0, 0] }, { width: 2, height: 2, indices: [1, 1, 1, 1] }] }));
// A 3x2 screen whose first frame covers only column 1, with index 2 transparent: green, transparent; the rest of the
// screen stays transparent.
out('partial-transparent.gif', gif({ width: 3, height: 2, palette: [RED, GREEN, WHITE, BLUE], frames: [
  { left: 1, top: 0, width: 1, height: 2, transparent: 2, indices: [1, 2] }] }));
// An interlaced 2x5 frame whose rows are 0,1,2,3,4 in palette order red, blue, green, white, red.
out('interlaced.gif', gif({ width: 2, height: 5, palette: [RED, BLUE, GREEN, WHITE], frames: [
  { width: 2, height: 5, interlaced: true, indices: [0, 0, 1, 1, 2, 2, 3, 3, 0, 0] }] }));
// Truncated LZW data: the header is valid, the image data stops mid-block.
const broken = gif({ width: 2, height: 2, palette: [RED, BLUE], frames: [{ width: 2, height: 2, indices: [0, 1, 1, 0] }] });
out('truncated.gif', broken.slice(0, broken.length - 6));

// Codex's audit of 89b2c674 (F1, F2, N1): a first frame larger than its 1x1 screen; a palette index with no colour;
// an impossible code after the frame's pixels; and image data with no end code.
out('frame-over-budget.gif', gif({ width: 1, height: 1, palette: [RED, BLUE], frames: [
  { width: 64, height: 64, indices: new Array(64 * 64).fill(0) }] }));
out('undefined-palette-index.gif', gif({ width: 2, height: 2, palette: [RED, BLUE], exactTable: true, frames: [
  { width: 2, height: 2, indices: [3, 3, 3, 3] }] }));
{
  // clear,0 x4 then an impossible code (7 with 3-bit codes) before the end code.
  const codes = [4, 0, 4, 0, 4, 0, 4, 0, 7, 5];
  const bytes = []; let acc = 0; let bits = 0;
  for (const code of codes) { acc |= code << bits; bits += 3; while (bits >= 8) { bytes.push(acc & 255); acc >>= 8; bits -= 8; } }
  if (bits) bytes.push(acc & 255);
  const head = gif({ width: 2, height: 2, palette: [RED, BLUE], frames: [{ width: 2, height: 2, indices: [0, 0, 0, 0] }] });
  const dataStart = 13 + 12 + 8 + 10; // header, 4-colour table, graphic control extension, image descriptor
  out('bad-lzw-after-pixels.gif', [...head.slice(0, dataStart), 2, bytes.length, ...bytes, 0, 0x3b]);
  // The same pixels with no end code at all.
  const noEnd = [4, 0, 4, 0, 4, 0, 4, 0];
  const nb = []; acc = 0; bits = 0;
  for (const code of noEnd) { acc |= code << bits; bits += 3; while (bits >= 8) { nb.push(acc & 255); acc >>= 8; bits -= 8; } }
  if (bits) nb.push(acc & 255);
  out('missing-lzw-end.gif', [...head.slice(0, dataStart), 2, nb.length, ...nb, 0, 0x3b]);
}

// ---- WebP -----------------------------------------------------------------------------------------------------
function canvasWebp(width, height, draw, quality) {
  const canvas = createCanvas(width, height); const context = canvas.getContext('2d'); draw(context);
  return canvas.toBuffer('image/webp', quality);
}
// Lossless (VP8L) 3x2: top row red, bottom row blue.
out('static-lossless.webp', canvasWebp(3, 2, (c) => { c.fillStyle = '#ff0000'; c.fillRect(0, 0, 3, 1); c.fillStyle = '#0000ff'; c.fillRect(0, 1, 3, 1); }, 100));
// Half-transparent pixels make the encoder write VP8X with alpha.
out('static-alpha.webp', canvasWebp(2, 2, (c) => { c.fillStyle = 'rgba(0,255,0,0.5)'; c.fillRect(0, 0, 2, 2); }, 100));

function chunk(type, payload) {
  const body = Buffer.from(payload); const pad = body.length & 1 ? Buffer.from([0]) : Buffer.alloc(0);
  const head = Buffer.alloc(8); head.write(type, 0, 'latin1'); head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body, pad]);
}
function riff(chunks) {
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks]);
  const head = Buffer.alloc(8); head.write('RIFF', 0, 'latin1'); head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}
const u24 = (n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255];
// An animated WebP of two copies of the lossless frame: VP8X with the animation flag, ANIM and two ANMF.
{
  const still = Buffer.from(canvasWebp(3, 2, (c) => { c.fillStyle = '#ff0000'; c.fillRect(0, 0, 3, 2); }, 100));
  const frameChunk = still.subarray(12); // the image chunk after 'RIFF' size 'WEBP'
  const anmf = Buffer.concat([Buffer.from([...u24(0), ...u24(0), ...u24(2), ...u24(1), ...u24(100), 0]), frameChunk]);
  const vp8x = Buffer.from([0x02, 0, 0, 0, ...u24(2), ...u24(1)]);
  out('animated.webp', riff([chunk('VP8X', vp8x), chunk('ANIM', [0, 0, 0, 0, 0, 0]), chunk('ANMF', anmf), chunk('ANMF', anmf)]));
}
// Plain VP8 (lossy) and VP8L (lossless) files, with no VP8X header, from jSquash's own encoder.
{
  const { readFileSync } = await import('node:fs');
  const encoder = await import('@jsquash/webp/encode.js');
  const wasm = await WebAssembly.compile(readFileSync(new URL('../../../../node_modules/@jsquash/webp/codec/enc/webp_enc.wasm', import.meta.url)));
  await encoder.init(wasm);
  const data = new Uint8ClampedArray(4 * 2 * 4);
  for (let i = 0; i < 8; i++) data.set(i < 4 ? [255, 0, 0, 255] : [0, 0, 255, 255], i * 4);
  const image = { width: 4, height: 2, data, colorSpace: 'srgb' };
  out('plain-lossless.webp', new Uint8Array(await encoder.default(image, { lossless: 1, exact: 1 })));
  // Lossy is solid red: chroma subsampling blends a colour edge in an image this small.
  const red = new Uint8ClampedArray(4 * 4 * 4); for (let i = 0; i < 16; i++) red.set([255, 0, 0, 255], i * 4);
  out('plain-lossy.webp', new Uint8Array(await encoder.default({ width: 4, height: 4, data: red, colorSpace: 'srgb' }, { quality: 90 })));
}
console.log('fixtures written to', here);
