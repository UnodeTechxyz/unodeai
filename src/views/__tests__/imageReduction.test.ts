import { describe, expect, it } from 'vitest';
import { admitReducedImage, COPY_MAX_BYTES, imageHash, reductionFacts } from '../imageReduction';
import { MAX_INLINE_IMAGE_BYTES } from '../../attachments';
import { insertChunk, largePng, solidPng } from '../../backend/__tests__/reducedImageFixtures';

import { PRESENTATION_JPEG, withExifOrientation } from '../../backend/__tests__/jpegImageFixtures';

const jpegSegment = (marker: number, body: Buffer) => {
  const header = Buffer.alloc(4);
  header.writeUInt16BE(marker); header.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([header, body]);
};

const budget = 128 * 1024 * 1024;
const claim = (copy: Buffer, width = 1, height = 1) => ({ generation: 1, hash: imageHash(copy), mime: 'image/png', width, height });

describe('reduced image facts and host admission', () => {
  it('only preflights strictly larger, static images within the pixel budget', () => {
    expect(reductionFacts(largePng(MAX_INLINE_IMAGE_BYTES), budget)).toBeUndefined();
    const original = largePng();
    expect(reductionFacts(original, budget)).toMatchObject({ width: 1, height: 1, originalHash: imageHash(original) });
    const animated = insertChunk(original, 'acTL', Buffer.from([0, 0, 0, 2, 0, 0, 0, 0]));
    expect(reductionFacts(animated, budget)).toBeUndefined();
    expect(reductionFacts(original, original.length + 1)).toBeUndefined();
  });

  it('checks JPEG metadata and oriented dimensions without decoding the original pixels', () => {
    const padding = jpegSegment(0xffed, Buffer.alloc(65500));
    const jpegClaim = (bytes: Buffer) => ({ ...claim(bytes, 3, 2), mime: 'image/jpeg' });
    const normal = { width: 3, height: 2, orientation: 1, originalHash: 'fixture' };
    expect(admitReducedImage(PRESENTATION_JPEG, jpegClaim(PRESENTATION_JPEG), normal)).toBeDefined();
    for (const marker of [0xffe1, 0xffed, 0xfffe]) {
      const jpeg = Buffer.concat([PRESENTATION_JPEG.subarray(0, 2), jpegSegment(marker, Buffer.from('metadata')), PRESENTATION_JPEG.subarray(2)]);
      expect(admitReducedImage(jpeg, jpegClaim(jpeg), normal)).toBeUndefined();
    }
    for (const orientation of [2, 6, 7, 8]) {
      const small = withExifOrientation(orientation);
      const big = Buffer.concat([small.subarray(0, 2), ...Array(161).fill(padding), small.subarray(2)]);
      const facts = reductionFacts(big, budget)!;
      expect(facts).toMatchObject({ width: 3, height: 2, orientation });
      const width = orientation >= 5 ? 2 : 3, height = orientation >= 5 ? 3 : 2;
      const copy = solidPng(width, height);
      expect(admitReducedImage(copy, claim(copy, width, height), facts)).toBeDefined();
      if (orientation >= 5) expect(admitReducedImage(PRESENTATION_JPEG, jpegClaim(PRESENTATION_JPEG), facts)).toBeUndefined();
    }
  });

  it('rejects a JFIF APP0 carrying an embedded RGB thumbnail', () => {
    const normal = { width: 3, height: 2, orientation: 1, originalHash: 'fixture' };
    // Replace the fixture's thumbnail-free APP0 with a 1x1 RGB thumbnail.
    const app0 = Buffer.from(PRESENTATION_JPEG.subarray(6, 20));
    expect(app0.toString('ascii', 0, 5)).toBe('JFIF\0');
    app0[12] = app0[13] = 1;
    const jpeg = Buffer.concat([PRESENTATION_JPEG.subarray(0, 2),
      jpegSegment(0xffe0, Buffer.concat([app0, Buffer.from([12, 34, 56])])), PRESENTATION_JPEG.subarray(20)]);
    const jpegClaim = (bytes: Buffer) => ({ ...claim(bytes, 3, 2), mime: 'image/jpeg' });
    expect(admitReducedImage(PRESENTATION_JPEG, jpegClaim(PRESENTATION_JPEG), normal)).toBeDefined();
    expect(admitReducedImage(jpeg, jpegClaim(jpeg), normal)).toBeUndefined();
  });

  it('strips Chromium canvas ICC_PROFILE APP2 bytes before forwarding a valid JPEG copy', () => {
    const facts = { width: 3, height: 2, orientation: 1, originalHash: 'fixture' };
    const jpegClaim = (bytes: Buffer) => ({ ...claim(bytes, 3, 2), mime: 'image/jpeg' });
    const iccSegment = (sequence: number, count: number) => jpegSegment(0xffe2,
      Buffer.concat([Buffer.from('ICC_PROFILE\0'), Buffer.from([sequence, count]), Buffer.from('profile payload must not be sent')]));
    const withSegments = (...segments: Buffer[]) => Buffer.concat([PRESENTATION_JPEG.subarray(0, 2), ...segments, PRESENTATION_JPEG.subarray(2)]);
    const encoded = withSegments(iccSegment(1, 2), iccSegment(2, 2));
    const before = Buffer.from(encoded);
    expect(admitReducedImage(encoded, jpegClaim(encoded), facts)).toMatchObject({
      hash: imageHash(PRESENTATION_JPEG), size: PRESENTATION_JPEG.length,
      dataBase64: PRESENTATION_JPEG.toString('base64'), copyWidth: 3, copyHeight: 2,
    });
    expect(encoded).toEqual(before);
    expect(admitReducedImage(encoded, jpegClaim(PRESENTATION_JPEG), facts)).toBeUndefined();
    for (const bytes of [withSegments(iccSegment(0, 1)), withSegments(iccSegment(2, 1)),
      withSegments(jpegSegment(0xffe2, Buffer.concat([Buffer.from('OTHER_DATA!\0'), Buffer.from([1, 1]), Buffer.from('arbitrary APP2 metadata')]))),
      withSegments(iccSegment(1, 1), jpegSegment(0xffe1, Buffer.from('EXIF metadata'))),
      withSegments(iccSegment(1, 1), jpegSegment(0xfffe, Buffer.from('comment')))]) {
      expect(admitReducedImage(bytes, jpegClaim(bytes), facts)).toBeUndefined();
    }
  });

  it('checks actual encoded bytes, hash, MIME, dimensions and metadata', () => {
    const facts = reductionFacts(largePng(), budget)!;
    const png = solidPng();
    expect(admitReducedImage(png, claim(png), facts)).toMatchObject({ copyWidth: 1, copyHeight: 1, hash: imageHash(png) });
    expect(admitReducedImage(png, { ...claim(png), hash: '0'.repeat(64) }, facts)).toBeUndefined();
    expect(admitReducedImage(png, claim(png, 2), facts)).toBeUndefined();
    expect(admitReducedImage(png, { ...claim(png), mime: 'image/jpeg' }, facts)).toBeUndefined();
    for (const type of ['tEXt', 'iTXt', 'zTXt', 'eXIf', 'vpAg']) {
      const withMetadata = insertChunk(png, type, Buffer.from('secret'));
      expect(admitReducedImage(withMetadata, claim(withMetadata), facts)).toBeUndefined();
    }
    const tooBig = solidPng(1024, 1024);
    expect(tooBig.length).toBeGreaterThan(COPY_MAX_BYTES);
    expect(admitReducedImage(tooBig, claim(tooBig, 1024, 1024), { ...facts, width: 1024, height: 1024 })).toBeUndefined();
  });
});
