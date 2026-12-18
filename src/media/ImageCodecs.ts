/*---------------------------------------------------------------------------------------------
 *  UnodeAi - static WebP and first-frame GIF decoding (v0.9.111, slice 0)
 *
 *  Pure functions over captured bytes: no path, no URL, no network, no canvas and no native module. The WebP decoder
 *  is jSquash's libwebp build, initialised with a WasmModule the host compiled from the extension's own
 *  pinned file (ImageDecoder.ts), never fetched. GIF is decoded by gifuct-js, first image frame only.
 *  Dimensions and the frame count are read before any pixel decode, and the RGBA size is held to the caller's
 *  memory budget, as the PNG and JPEG decoders are.
 *--------------------------------------------------------------------------------------------*/

import { ImageDecodeFailure } from '../office/PngDecode';
import type { WasmModule } from './wasm';

export interface DecodedRgba { width: number; height: number; rgba: Uint8Array }

/** What the header says, before any pixel is decoded. */
export interface ImageHeaderFacts {
  format: 'webp' | 'gif';
  width: number;
  height: number;
  /** WebP: the animation flag or an ANIM chunk. GIF: more than one image frame (counted by the decoder). */
  animated: boolean;
}

const invalid = (): never => { throw new ImageDecodeFailure('invalid-image'); };
const ascii = (bytes: Uint8Array, start: number, end: number) => Buffer.from(bytes.subarray(start, end)).toString('latin1');
const u16 = (bytes: Uint8Array, at: number) => bytes[at] | (bytes[at + 1] << 8);
const u24 = (bytes: Uint8Array, at: number) => bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);

function budgetCheck(width: number, height: number, memoryBudget: number): void {
  const rgbaBytes = width * height * 4;
  if (!Number.isSafeInteger(rgbaBytes) || !Number.isFinite(memoryBudget) || rgbaBytes > memoryBudget) {
    throw new ImageDecodeFailure('out-of-memory');
  }
}

/** A RIFF WebP container's canvas size and animation flag (VP8, VP8L or VP8X first chunk). */
export function webpHeader(bytes: Uint8Array): ImageHeaderFacts {
  if (bytes.length < 30 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 12) !== 'WEBP') return invalid();
  const riffSize = (bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24)) >>> 0;
  if (riffSize + 8 > bytes.length || riffSize < 4) return invalid();
  const first = ascii(bytes, 12, 16);
  let width = 0; let height = 0; let animated = false;
  if (first === 'VP8 ') {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return invalid();
    width = u16(bytes, 26) & 0x3fff; height = u16(bytes, 28) & 0x3fff;
  } else if (first === 'VP8L') {
    if (bytes[20] !== 0x2f) return invalid();
    const bits = (bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24)) >>> 0;
    width = (bits & 0x3fff) + 1; height = ((bits >>> 14) & 0x3fff) + 1;
  } else if (first === 'VP8X') {
    animated = (bytes[20] & 0x02) !== 0;
    width = u24(bytes, 24) + 1; height = u24(bytes, 27) + 1;
    // An ANIM chunk anywhere also marks an animation, whatever the flag says.
    for (let at = 12; at + 8 <= Math.min(bytes.length, riffSize + 8);) {
      const size = (bytes[at + 4] | (bytes[at + 5] << 8) | (bytes[at + 6] << 16) | (bytes[at + 7] << 24)) >>> 0;
      if (ascii(bytes, at, at + 4) === 'ANIM' || ascii(bytes, at, at + 4) === 'ANMF') { animated = true; break; }
      const next = at + 8 + size + (size & 1);
      if (next <= at) break;
      at = next;
    }
  } else return invalid();
  if (!width || !height) return invalid();
  return { format: 'webp', width, height, animated };
}

/** A GIF's logical screen size; the frame count is the decoder's. */
export function gifHeader(bytes: Uint8Array): Omit<ImageHeaderFacts, 'animated'> {
  if (bytes.length < 13) return invalid();
  const signature = ascii(bytes, 0, 6);
  if (signature !== 'GIF87a' && signature !== 'GIF89a') return invalid();
  const width = u16(bytes, 6); const height = u16(bytes, 8);
  if (!width || !height) return invalid();
  return { format: 'gif', width, height };
}

type WebpModule = { init(module: WasmModule): Promise<void> | void; default(buffer: ArrayBuffer): Promise<{ width: number; height: number; data: Uint8ClampedArray }> };
let webpReady: { module: WasmModule; codec: Promise<WebpModule> } | undefined;

/** A static WebP's pixels. An animated WebP is refused as unsupported: this version does not analyse it. */
export async function decodeStaticWebp(bytes: Uint8Array, wasm: WasmModule, memoryBudget: number): Promise<DecodedRgba> {
  const header = webpHeader(bytes);
  if (header.animated) throw new ImageDecodeFailure('unsupported-image');
  budgetCheck(header.width, header.height, memoryBudget);
  if (!webpReady || webpReady.module !== wasm) {
    webpReady = { module: wasm, codec: (async () => {
      const codec = await import('@jsquash/webp/decode.js') as unknown as WebpModule;
      await codec.init(wasm);
      return codec;
    })() };
  }
  const codec = await webpReady.codec;
  let decoded: { width: number; height: number; data: Uint8ClampedArray };
  try {
    const copy = new Uint8Array(bytes.byteLength); copy.set(bytes);
    decoded = await codec.default(copy.buffer);
  } catch {
    return invalid();
  }
  if (decoded.width !== header.width || decoded.height !== header.height || decoded.data.length !== header.width * header.height * 4) return invalid();
  return { width: decoded.width, height: decoded.height, rgba: new Uint8Array(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength) };
}

/**
 * The GIF's block structure, walked to the trailer, and its first image frame checked before anything decompresses
 * it: the frame lies inside the logical screen and within the memory budget, and every LZW code of its data, to the
 * end code, is one that can be, with each colour index naming an entry of the frame's colour table (or its
 * transparent index) and enough pixels for the frame. gifuct-js fills a short frame, stops quietly at a bad code
 * and draws an index with no colour as black, so a damaged file would otherwise decode to an image it does not hold.
 * Data that runs out without an end code after a complete frame is accepted, as decoders commonly do.
 * Returns the number of image frames.
 */
export function checkGifStructure(bytes: Uint8Array, memoryBudget: number): number {
  const screen = gifHeader(bytes);
  const packed = bytes[10];
  const globalColours = (packed & 0x80) ? 1 << ((packed & 7) + 1) : 0;
  let at = 13 + 3 * globalColours;
  const subBlocks = (): Uint8Array[] => {
    const blocks: Uint8Array[] = [];
    for (;;) {
      if (at >= bytes.length) return invalid();
      const size = bytes[at++];
      if (size === 0) return blocks;
      if (at + size > bytes.length) return invalid();
      blocks.push(bytes.subarray(at, at + size)); at += size;
    }
  };
  let frames = 0;
  let transparent: number | undefined;
  for (;;) {
    if (at >= bytes.length) return invalid();
    const introducer = bytes[at++];
    if (introducer === 0x3b) break;
    if (introducer === 0x21) {
      if (at >= bytes.length) return invalid();
      const label = bytes[at++];
      const extension = subBlocks();
      // A graphic control extension names the transparent index of the image that follows it.
      if (label === 0xf9 && frames === 0) transparent = extension[0]?.length === 4 && (extension[0][0] & 1) ? extension[0][3] : undefined;
      continue;
    }
    if (introducer !== 0x2c || at + 9 > bytes.length) return invalid();
    const left = u16(bytes, at); const top = u16(bytes, at + 2); const width = u16(bytes, at + 4); const height = u16(bytes, at + 6);
    const flags = bytes[at + 8]; at += 9;
    if (!width || !height) return invalid();
    const localColours = (flags & 0x80) ? 1 << ((flags & 7) + 1) : 0;
    at += 3 * localColours;
    if (at >= bytes.length) return invalid();
    const minCodeSize = bytes[at++];
    if (minCodeSize < 2 || minCodeSize > 8) return invalid();
    const data = subBlocks();
    if (frames === 0) {
      if (left + width > screen.width || top + height > screen.height) return invalid();
      budgetCheck(width, height, memoryBudget);
      const colours = localColours || globalColours;
      if (!colours) return invalid();
      checkLzw(minCodeSize, data, width * height, (index) => index < colours || index === transparent);
    }
    frames++;
  }
  if (frames === 0) return invalid();
  return frames;
}

/**
 * Every code of an LZW stream, to its end code or the end of its data: a code that cannot be at that point, or a
 * colour index that names no colour, is invalid, and so is a stream that yields fewer pixels than the frame holds.
 */
function checkLzw(minCodeSize: number, blocks: Uint8Array[], wanted: number, colourExists: (index: number) => boolean): void {
  const clear = 1 << minCodeSize; const end = clear + 1;
  const lengths: number[] = [];
  let codeSize = minCodeSize + 1; let next = end + 1; let previous = -1; let produced = 0;
  let datum = 0; let bits = 0;
  const reset = () => { codeSize = minCodeSize + 1; next = end + 1; previous = -1; lengths.length = 0; for (let i = 0; i < clear; i++) lengths[i] = 1; };
  reset();
  const finish = () => { if (produced < wanted) invalid(); };
  for (const block of blocks) {
    for (const byte of block) {
      datum |= byte << bits; bits += 8;
      while (bits >= codeSize) {
        const code = datum & ((1 << codeSize) - 1); datum >>>= codeSize; bits -= codeSize;
        if (code === clear) { reset(); continue; }
        if (code === end) { finish(); return; }
        if (previous === -1) {
          // After a clear only a literal can come: one colour index.
          if (code >= clear || !colourExists(code)) invalid();
          produced += 1; previous = code;
          continue;
        }
        if (code > next) invalid();
        // Every pixel of a table entry is a literal already checked when it first appeared.
        if (code < clear && !colourExists(code)) invalid();
        const length = code === next ? lengths[previous] + 1 : lengths[code];
        if (next < 4096) { lengths[next] = lengths[previous] + 1; next++; if (next === (1 << codeSize) && codeSize < 12) codeSize++; }
        produced += length; previous = code;
      }
    }
  }
  finish();
}

interface GifFrame { image?: unknown }
interface GifParsed { lsd: { width: number; height: number }; gct?: unknown; frames: GifFrame[] }
interface GifPatch { dims: { top: number; left: number; width: number; height: number }; patch: Uint8ClampedArray }

/**
 * The first image frame of a GIF, composed onto its logical screen: the frame's patch at its offset, transparent
 * pixels and the area outside the frame left transparent. Only that frame is decompressed.
 */
export async function decodeGifFirstFrame(bytes: Uint8Array, memoryBudget: number): Promise<DecodedRgba & { imageFrames: number }> {
  const header = gifHeader(bytes);
  budgetCheck(header.width, header.height, memoryBudget);
  checkGifStructure(bytes, memoryBudget);
  const gif = await import('gifuct-js') as unknown as { parseGIF(buffer: ArrayBuffer): GifParsed; decompressFrame(frame: GifFrame, gct: unknown, patch: boolean): GifPatch };
  let parsed: GifParsed; let first: GifPatch;
  try {
    const copy = new Uint8Array(bytes.byteLength); copy.set(bytes);
    parsed = gif.parseGIF(copy.buffer);
    const frame = parsed.frames.find(candidate => candidate.image);
    if (!frame) return invalid();
    first = gif.decompressFrame(frame, parsed.gct, true);
  } catch {
    return invalid();
  }
  const { top, left, width, height } = first.dims;
  if (parsed.lsd.width !== header.width || parsed.lsd.height !== header.height || width <= 0 || height <= 0
    || first.patch.length !== width * height * 4) return invalid();
  const rgba = new Uint8Array(header.width * header.height * 4);
  for (let y = 0; y < height; y++) {
    const targetY = top + y;
    if (targetY < 0 || targetY >= header.height) continue;
    for (let x = 0; x < width; x++) {
      const targetX = left + x;
      if (targetX < 0 || targetX >= header.width) continue;
      const from = (y * width + x) * 4; const to = (targetY * header.width + targetX) * 4;
      rgba[to] = first.patch[from]; rgba[to + 1] = first.patch[from + 1];
      rgba[to + 2] = first.patch[from + 2]; rgba[to + 3] = first.patch[from + 3];
    }
  }
  return { width: header.width, height: header.height, rgba, imageFrames: parsed.frames.filter(candidate => candidate.image).length };
}
