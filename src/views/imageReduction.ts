import { createHash } from 'node:crypto';
import { imageForTransport } from '../content/ContentAdmission';
import { jpegHeader } from '../office/JpegDecode';
import { MAX_INLINE_IMAGE_BYTES } from '../attachments';
import type { UserAttachment } from '../types';

export const COPY_MAX_BYTES = 3670016;
export const COPY_MAX_EDGE = 2048;
export const imageHash = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

export function reductionFacts(bytes: Buffer, budget: number) {
  if (bytes.length <= MAX_INLINE_IMAGE_BYTES) return;
  const facts = imageForTransport(bytes, budget);
  if ('reason' in facts || facts.animated) return;
  const { width, height, mimeType } = facts;
  const pixels = width * height;
  const target = Math.min(1, COPY_MAX_EDGE / Math.max(width, height));
  const scratch = Math.max(1, Math.round(width * target)) * Math.max(1, Math.round(height * target)) * 12;
  if (!Number.isSafeInteger(pixels) || pixels <= 0 || bytes.length + pixels * 8 + scratch + COPY_MAX_BYTES > budget) return;
  const orientation = mimeType === 'image/jpeg' ? jpegHeader(bytes).orientation : 1;
  return { width, height, orientation, originalHash: imageHash(bytes) };
}
export type ReductionFacts = NonNullable<ReturnType<typeof reductionFacts>>;
export interface CopyClaim { generation: number; hash: string; width: number; height: number; mime: string }

// Chromium's sRGB canvas JPEG encoder writes an ICC_PROFILE APP2 segment. It is not needed in
// the request copy (which is drawn into an sRGB canvas). Strip the complete segment, never allow
// its arbitrary profile payload to reach the model. Other metadata remains subject to the same
// strict container check. Do not scan entropy-coded data or alter the original attachment.
function withoutJpegIccProfile(bytes: Buffer): Buffer | undefined {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
  const parts: Buffer[] = [];
  let keepFrom = 0;
  for (let at = 2; at < bytes.length;) {
    const markerStart = at;
    if (bytes[at++] !== 0xff) return;
    while (at < bytes.length && bytes[at] === 0xff) at++;
    const marker = bytes[at++];
    if (marker === 0xda || marker === 0xd9) break;
    if (at + 2 > bytes.length) return;
    const length = bytes.readUInt16BE(at);
    if (length < 2 || at + length > bytes.length) return;
    if (marker === 0xe2 && length > 16 && bytes.toString('latin1', at + 2, at + 14) === 'ICC_PROFILE\0'
      && bytes[at + 14] > 0 && bytes[at + 14] <= bytes[at + 15]) {
      parts.push(bytes.subarray(keepFrom, markerStart));
      keepFrom = at + length;
    }
    at += length;
  }
  return parts.length ? Buffer.concat([...parts, bytes.subarray(keepFrom)]) : bytes;
}

// Restrict to encoder-produced coding and colour chunks, not arbitrary metadata.
function cleanContainer(bytes: Buffer, mime: string): boolean {
  if (mime === 'image/png') {
    for (let at = 8; at + 12 <= bytes.length;) {
      const length = bytes.readUInt32BE(at);
      const type = bytes.toString('latin1', at + 4, at + 8);
      if (!['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'sRGB', 'gAMA', 'cHRM', 'pHYs'].includes(type)) return false;
      at += length + 12;
      if (type === 'IEND') return at === bytes.length;
    }
    return false;
  }
  // Inspect markers throughout the scan, including progressive scans. Stuffed FF and restart markers carry pixels.
  for (let at = 2; at < bytes.length;) {
    if (bytes[at++] !== 255) continue;
    while (bytes[at] === 255) at++;
    const marker = bytes[at++];
    if (marker === 0 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9) return at === bytes.length;
    if (at + 2 > bytes.length) return false;
    const length = bytes.readUInt16BE(at);
    if (length < 2 || at + length > bytes.length) return false;
    if (marker === 0xe0) {
      if (length !== 16 || bytes.toString('ascii', at + 2, at + 7) !== 'JFIF\0' || bytes[at + 14] || bytes[at + 15]) return false;
    } else if (![0xc0, 0xc1, 0xc2, 0xc4, 0xda, 0xdb, 0xdd].includes(marker)) return false;
    at += length;
  }
  return false;
}

export function admitReducedImage(bytes: Buffer, claim: CopyClaim, facts: ReductionFacts): UserAttachment['reducedImage'] {
  if (!bytes.length || bytes.length > COPY_MAX_BYTES || imageHash(bytes) !== claim.hash) return;
  const requestBytes = claim.mime === 'image/jpeg' ? withoutJpegIccProfile(bytes) : bytes;
  if (!requestBytes?.length) return;
  const parsed = imageForTransport(requestBytes, COPY_MAX_EDGE ** 2 * 4);
  if ('reason' in parsed || parsed.animated || !['image/png', 'image/jpeg'].includes(parsed.mimeType)
    || parsed.mimeType !== claim.mime || parsed.width !== claim.width || parsed.height !== claim.height
    || Math.max(parsed.width, parsed.height) > COPY_MAX_EDGE || !cleanContainer(requestBytes, parsed.mimeType)) return;
  const swapped = facts.orientation >= 5;
  const width = swapped ? facts.height : facts.width, height = swapped ? facts.width : facts.height;
  if (![COPY_MAX_EDGE, 1536, 1024, 768, 512].some(edge => {
    const scale = Math.min(1, edge / Math.max(width, height));
    return parsed.width === Math.max(1, Math.round(width * scale)) && parsed.height === Math.max(1, Math.round(height * scale));
  })) return;
  return { ...facts, mime: parsed.mimeType, dataBase64: requestBytes.toString('base64'), size: requestBytes.length,
    copyWidth: parsed.width, copyHeight: parsed.height, hash: requestBytes === bytes ? claim.hash : imageHash(requestBytes) };
}
