import { deflateSync } from 'node:zlib';
import { crc32 } from '../../office/PngDecode';
import { MAX_INLINE_IMAGE_BYTES } from '../../attachments';
import { imageHash } from '../../views/imageReduction';
import type { UserAttachment } from '../../types';

export function chunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4, 'latin1');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}
export function solidPng(width = 1, height = 1): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((width * 4 + 1) * height), { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
}
export function insertChunk(png: Buffer, type: string, data: Buffer): Buffer {
  return Buffer.concat([png.subarray(0, 33), chunk(type, data), png.subarray(33)]);
}
export function largePng(size = MAX_INLINE_IMAGE_BYTES + 1, width = 1, height = 1): Buffer {
  const png = solidPng(width, height);
  const data = Buffer.alloc(size - png.length - 12, 65);
  data.write('Comment\0');
  return insertChunk(png, 'tEXt', data);
}
export function reducedFixture(): UserAttachment {
  const original = largePng();
  const copy = solidPng();
  return { name: 'photo.png', kind: 'image', mime: 'image/png', size: original.length, dataBase64: original.toString('base64'),
    reducedImage: { mime: 'image/png', size: copy.length, dataBase64: copy.toString('base64'),
      hash: imageHash(copy), originalHash: imageHash(original), width: 1, height: 1, copyWidth: 1, copyHeight: 1, orientation: 1 } };
}
