/*---------------------------------------------------------------------------------------------
 *  UnodeAi - what captured bytes are, before anything uses them (v0.9.111, slice A)
 *
 *  One judgement for a byte snapshot that was already captured under the existing read authority: text, image,
 *  binary, unsupported or invalid. It reads no setting, grants no access, opens no path and makes no network call;
 *  the caller supplies the bytes and its memory budget. A declared name or MIME type is never trusted over the bytes.
 *
 *  An image is admitted with its facts (format, size, animation) and one PNG representation for a model:
 *  - a static PNG is its own representation, after a complete decode;
 *  - a JPEG (orientation applied), a static WebP and a GIF's first frame are decoded and re-encoded as PNG, and the
 *    representation says it is derived;
 *  - an animated PNG or WebP is recognised and refused as unsupported: this version does not analyse it.
 *  The original bytes and their hash stay the source's identity; a derived PNG is never described as the original.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'node:crypto';
import UPNG from '@pdf-lib/upng';
import { decodeUtf8Strict, sniffContent } from '../contentSniff';
import { decodeJpeg, jpegHeader } from '../office/JpegDecode';
import { crc32, decodePng, ImageDecodeFailure } from '../office/PngDecode';
import { decodeImage, ImageDecodeError, type ImageDecodeOptions } from '../media/ImageDecoder';
import { checkGifStructure, gifHeader, webpHeader } from '../media/ImageCodecs';
import { imageMimeFromBytes } from './ContentAssetStore';

export type ImageFormat = 'png' | 'jpeg' | 'webp' | 'gif';

export interface ImageRepresentation {
  kind: 'original' | 'derived-png';
  /** A derived representation is always PNG; an original keeps its own type. */
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  /** False for an original sent after a structure check only (admitStaticOriginal): no pixels were decoded here. */
  locallyDecoded: boolean;
  bytes: Uint8Array;
  sha256: string;
  width: number;
  height: number;
  /** What was done to reach this representation, in order; empty for an original. */
  transform: string[];
}

export interface ImageAdmission {
  kind: 'image';
  format: ImageFormat;
  source: { sha256: string; bytes: number };
  width: number;
  height: number;
  animated: boolean;
  /** GIF: the number of image frames; the representation is frame 1. */
  imageFrames?: number;
  representation: ImageRepresentation;
}

export type ContentAdmission =
  | ImageAdmission
  | { kind: 'text'; source: { sha256: string; bytes: number } }
  | { kind: 'binary'; source: { sha256: string; bytes: number }; label?: string }
  | { kind: 'unsupported'; source: { sha256: string; bytes: number }; format?: ImageFormat; reason: string }
  | { kind: 'invalid'; source: { sha256: string; bytes: number }; format?: ImageFormat; reason: string };

export interface ImageAdmissionOptions {
  memoryBudget: number;
  signal?: AbortSignal;
  /** Tests only: the decode worker and WebP decoder file. */
  decoder?: Pick<ImageDecodeOptions, 'workerScript' | 'wasmFile' | 'timeoutMs'>;
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const FORMATS: Record<string, ImageFormat> = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp', 'image/gif': 'gif' };
const ANIMATED_IMAGE_REASON = 'an animated image the local decoder cannot render. Supply a still PNG or JPEG copy';

function pngOf(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const pixels = rgba.byteOffset === 0 && rgba.byteLength === rgba.buffer.byteLength ? rgba.buffer : rgba.slice().buffer;
  return new Uint8Array(UPNG.encode([pixels as ArrayBuffer], width, height, 0));
}

function derived(rgbaOrPng: { png: Uint8Array } | { rgba: Uint8Array }, width: number, height: number, transform: string[]): ImageRepresentation {
  const bytes = 'png' in rgbaOrPng ? rgbaOrPng.png : pngOf(rgbaOrPng.rgba, width, height);
  return { kind: 'derived-png', mimeType: 'image/png', locallyDecoded: true, bytes, sha256: sha256(bytes), width, height, transform };
}

/** The image facts and PNG representation of captured bytes, or why they are not an image this version can show. */
export async function admitImage(bytes: Uint8Array, options: ImageAdmissionOptions): Promise<ContentAdmission> {
  const source = { sha256: sha256(bytes), bytes: bytes.byteLength };
  const mime = imageMimeFromBytes(bytes);
  if (!mime) return { kind: 'unsupported', source, reason: 'not a PNG, JPEG, WebP or GIF image' };
  const format = FORMATS[mime];
  const refusal = (error: unknown): ContentAdmission => {
    const code = error instanceof ImageDecodeFailure || error instanceof ImageDecodeError ? error.code : 'invalid-image';
    if (code === 'unsupported-image') return { kind: 'unsupported', source, format, reason: format === 'png' || format === 'webp' ? ANIMATED_IMAGE_REASON : 'an image form this version does not analyse' };
    if (code === 'out-of-memory') return { kind: 'unsupported', source, format, reason: 'larger than the local decoder memory limit. Supply a smaller copy' };
    if (code === 'decoder-unavailable' || code === 'decode-worker-failed' || code === 'decode-timeout') return { kind: 'unsupported', source, format, reason: 'the local image decoder could not run. Supply a PNG or JPEG copy' };
    if (code === 'cancelled') return { kind: 'unsupported', source, format, reason: 'the read was cancelled' };
    return { kind: 'invalid', source, format, reason: 'its image data is damaged or incomplete' };
  };
  try {
    if (format === 'png') {
      const decoded = decodePng(bytes, options.memoryBudget);
      const original: ImageRepresentation = { kind: 'original', mimeType: 'image/png', locallyDecoded: true, bytes, sha256: source.sha256, width: decoded.width, height: decoded.height, transform: [] };
      return { kind: 'image', format, source, width: decoded.width, height: decoded.height, animated: false, representation: original };
    }
    if (format === 'jpeg') {
      const decoded = decodeJpeg(bytes, options.memoryBudget);
      const transform = ['decoded JPEG', ...(decoded.orientation > 1 ? [`applied EXIF orientation ${decoded.orientation}`] : []), 're-encoded as PNG'];
      return { kind: 'image', format, source, width: decoded.width, height: decoded.height, animated: false,
        representation: derived({ png: new Uint8Array(decoded.png) }, decoded.width, decoded.height, transform) };
    }
    const decodeOptions: ImageDecodeOptions = { memoryBudget: options.memoryBudget, ...(options.signal ? { signal: options.signal } : {}), ...options.decoder };
    if (format === 'webp') {
      if (webpHeader(bytes).animated) return { kind: 'unsupported', source, format, reason: ANIMATED_IMAGE_REASON };
      const decoded = await decodeImage('webp', bytes, decodeOptions);
      return { kind: 'image', format, source, width: decoded.width, height: decoded.height, animated: false,
        representation: derived({ rgba: decoded.rgba }, decoded.width, decoded.height, ['decoded static WebP', 're-encoded as PNG']) };
    }
    gifHeader(bytes);
    const decoded = await decodeImage('gif', bytes, decodeOptions);
    const frames = decoded.imageFrames ?? 1;
    return { kind: 'image', format, source, width: decoded.width, height: decoded.height, animated: frames > 1, imageFrames: frames,
      representation: derived({ rgba: decoded.rgba }, decoded.width, decoded.height,
        [frames > 1 ? `took frame 1 of ${frames}` : 'decoded the GIF frame', 're-encoded as PNG']) };
  } catch (error) {
    return refusal(error);
  }
}

/**
 * A PNG's structure, as a decoder would need it, without decoding pixels: the signature; bounded chunks with valid
 * CRCs; IHDR first with valid fields (size, a bit depth allowed for its colour type, compression, filter, interlace);
 * PLTE when the colour type needs a palette; at least one IDAT with data, all IDATs consecutive; IEND last, at the end
 * of the data. An acTL marks animation. A PNG with no image data is not a PNG image (Codex's audit of 7802649d, F3).
 */
function pngStructure(bytes: Uint8Array): { width: number; height: number; animated: boolean } | undefined {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.length < 33 || !view.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return undefined;
  const depths: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
  let at = 8; let width = 0; let height = 0; let colourType = -1; let animated = false; let first = true;
  let palette = false; let dataChunks = 0; let dataBytes = 0; let dataEnded = false;
  while (at + 12 <= view.length) {
    const length = view.readUInt32BE(at); const type = view.toString('latin1', at + 4, at + 8);
    if (length > 0x7fffffff || length > view.length - at - 12) return undefined;
    if (crc32(view.subarray(at + 4, at + 8 + length)) !== view.readUInt32BE(at + 8 + length)) return undefined;
    const body = view.subarray(at + 8, at + 8 + length);
    if (first) {
      if (type !== 'IHDR' || length !== 13) return undefined;
      width = body.readUInt32BE(0); height = body.readUInt32BE(4); colourType = body[9];
      if (!width || !height || width > 0x7fffffff || height > 0x7fffffff || !depths[colourType]?.includes(body[8])
        || body[10] !== 0 || body[11] !== 0 || body[12] > 1) return undefined;
      first = false;
    } else if (type === 'IHDR') return undefined;
    if (dataChunks > 0 && type !== 'IDAT') dataEnded = true;
    if (type === 'PLTE') { if (dataChunks > 0 || length === 0 || length % 3) return undefined; palette = true; }
    if (type === 'IDAT') { if (dataEnded) return undefined; dataChunks++; dataBytes += length; }
    if (type === 'acTL') animated = true;
    at += length + 12;
    if (type === 'IEND') {
      if (at !== view.length || length !== 0 || dataChunks === 0 || dataBytes === 0 || (colourType === 3 && !palette)) return undefined;
      return { width, height, animated };
    }
  }
  return undefined;
}

/** Inspect a bounded original without decoding pixels or altering its bytes. */
export function imageForTransport(bytes: Uint8Array, memoryBudget: number): {
  mimeType: ImageRepresentation['mimeType']; width: number; height: number; animated: boolean;
} | { reason: string } {
  const mimeType = imageMimeFromBytes(bytes);
  if (!mimeType) return { reason: 'the local image formats are PNG, JPEG, WebP and GIF. Attach a PNG or JPEG copy' };
  try {
    const facts = mimeType === 'image/png' ? pngStructure(bytes) : mimeType === 'image/jpeg' ? jpegHeader(bytes)
      : mimeType === 'image/webp' ? webpHeader(bytes) : gifHeader(bytes);
    if (!facts) return { reason: 'the image data is damaged or incomplete' };
    if (facts.width * facts.height * 4 > memoryBudget) {
      return { reason: 'the image exceeds the local pixel memory limit. Attach a smaller copy' };
    }
    const animated = mimeType === 'image/gif' ? checkGifStructure(bytes, memoryBudget) > 1
      : 'animated' in facts && facts.animated === true;
    return { mimeType, width: facts.width, height: facts.height, animated };
  } catch {
    return { reason: 'the image data is damaged or incomplete' };
  }
}

/**
 * A static PNG, JPEG or WebP sent as its own original after a structure check only (the frozen design allows an
 * accepted static original without a local pixel decode; the representation says locallyDecoded: false). A GIF is
 * decoded to its first frame as admitImage does, and an animated PNG or WebP is refused.
 */
export async function admitStaticOriginal(bytes: Uint8Array, options: ImageAdmissionOptions & { preserveAnimation?: boolean }): Promise<ContentAdmission> {
  const source = { sha256: sha256(bytes), bytes: bytes.byteLength };
  const mime = imageMimeFromBytes(bytes);
  if (options.preserveAnimation && mime) {
    const facts = imageForTransport(bytes, options.memoryBudget);
    const format = FORMATS[mime];
    if ('reason' in facts) return { kind: 'unsupported', source, format, reason: facts.reason };
    const { width, height, animated } = facts;
    return { kind: 'image', format, source, width, height, animated, representation: {
      kind: 'original', mimeType: mime, locallyDecoded: false, bytes, sha256: source.sha256, width, height, transform: [],
    } };
  }
  if (mime === 'image/gif' || !mime) return admitImage(bytes, options);
  const format = FORMATS[mime];
  const animated: ContentAdmission = { kind: 'unsupported', source, format, reason: ANIMATED_IMAGE_REASON };
  const damaged: ContentAdmission = { kind: 'invalid', source, format, reason: 'its image data is damaged or incomplete' };
  let facts: { width: number; height: number } | undefined;
  try {
    if (mime === 'image/png') { const png = pngStructure(bytes); if (!png) return damaged; if (png.animated) return animated; facts = png; }
    else if (mime === 'image/webp') { const webp = webpHeader(bytes); if (webp.animated) return animated; facts = webp; }
    else facts = jpegHeader(bytes);
  } catch {
    return damaged;
  }
  const original: ImageRepresentation = { kind: 'original', mimeType: mime, locallyDecoded: false, bytes, sha256: source.sha256,
    width: facts.width, height: facts.height, transform: [] };
  return { kind: 'image', format, source, width: facts.width, height: facts.height, animated: false, representation: original };
}

/**
 * v0.9.111: the same judgement at the attachment entry, from structure only (no pixel decode, no refusal: an
 * attached image is always kept for saving). A short phrase for the attachment's location, so the agent sees what
 * read_image will make of it before it asks.
 */
export function describeAttachedImage(bytes: Uint8Array, memoryBudget: number): string {
  const mime = imageMimeFromBytes(bytes);
  const damaged = 'image data damaged or incomplete; local preview unavailable';
  try {
    if (mime === 'image/png') {
      const png = pngStructure(bytes);
      if (!png) return damaged;
      return png.animated ? `animated PNG ${png.width}x${png.height}; local preview unavailable` : `static PNG ${png.width}x${png.height}`;
    }
    if (mime === 'image/jpeg') { const jpeg = jpegHeader(bytes); return `JPEG ${jpeg.width}x${jpeg.height}`; }
    if (mime === 'image/webp') {
      const webp = webpHeader(bytes);
      return webp.animated ? `animated WebP ${webp.width}x${webp.height}; local preview unavailable` : `static WebP ${webp.width}x${webp.height}`;
    }
    if (mime === 'image/gif') {
      const gif = gifHeader(bytes); const frames = checkGifStructure(bytes, memoryBudget);
      return frames > 1 ? `animated GIF ${gif.width}x${gif.height}, ${frames} frames; local preview uses frame 1` : `GIF ${gif.width}x${gif.height}`;
    }
  } catch {
    return damaged;
  }
  return 'not a PNG, JPEG, WebP or GIF image; local preview unavailable';
}

/** Text, an image to decode, or other binary data: the cheap judgement before any decode. */
export function classifyContent(bytes: Uint8Array): 'text' | 'image' | 'binary' {
  if (imageMimeFromBytes(bytes)) return 'image';
  if (sniffContent(bytes).binary) return 'binary';
  return decodeUtf8Strict(bytes) === undefined ? 'binary' : 'text';
}
