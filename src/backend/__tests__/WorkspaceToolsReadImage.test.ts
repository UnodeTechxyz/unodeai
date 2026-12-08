/**
 * v0.9.111 (slice A): read_image through the real WorkspaceTools entry. The files, read roots, image decoders (the real
 * one-shot decode worker with the pinned WebP decoder) and the real Office preview worker are used; the route side is
 * the host's own visual packet, taken as each backend takes it.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { WorkspaceTools } from '../WorkspaceTools';
import { OpenAICompatBackend } from '../OpenAICompatBackend';
import { OfficeVisualDelivery } from '../../office/OfficeVisualDelivery';
import { OfficeRenderPureHost } from '../../office/OfficeRenderPureHost';
import { solidScreenshotPng } from './presentationImageFixtures';
import { PRESENTATION_JPEG, withExifOrientation } from './jpegImageFixtures';
import { crc32, decodePng } from '../../office/PngDecode';
import { deflateSync } from 'node:zlib';

const REPO = path.join(__dirname, '..', '..', '..');
const MEDIA_FIXTURES = path.join(REPO, 'src', 'media', '__tests__', 'fixtures');
const DEV_WASM = path.join(REPO, 'node_modules', '@jsquash', 'webp', 'codec', 'dec', 'webp_dec.wasm');
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const cleanup: string[] = [];
let previewWorker: string;

beforeAll(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-read-image-worker-'));
  cleanup.push(dir);
  previewWorker = path.join(dir, 'OfficeRenderPureWorker.cjs');
  await build({ entryPoints: [path.join(REPO, 'src', 'office', 'OfficeRenderPureWorker.ts')], outfile: previewWorker, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent' });
});
afterEach(async () => {
  for (const dir of cleanup.splice(1)) await fs.rm(dir, { recursive: true, force: true });
});

async function fixture(files: Record<string, Uint8Array | string>, allowed: string[] = ['read']) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-read-image-'));
  cleanup.push(root);
  for (const [name, bytes] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), bytes);
  }
  const tools = new WorkspaceTools(root, new Set(allowed), 'dev');
  tools.useOfficeVisualDelivery(new OfficeVisualDelivery((tools as unknown as { contentAssets: never }).contentAssets, new OfficeRenderPureHost(previewWorker)));
  tools.useImageDecoder({ wasmFile: DEV_WASM });
  return { root, tools };
}
const media = (name: string) => new Uint8Array(readFileSync(path.join(MEDIA_FIXTURES, name)));
const pngPixel = (base64: string) => {
  // The packet image is a PNG; decode it with the same strict decoder the host uses.
  const decoded = decodePng(Buffer.from(base64, 'base64'), 64 * 1024 * 1024);
  return { width: decoded.width, height: decoded.height, first: Array.from(decoded.pixels.subarray(0, 4)) };
};

/** A complete, CRC-valid RGBA PNG stored with uncompressed DEFLATE, so its file is larger than its pixels suggest. */
function storedPng(width: number, height: number): Buffer {
  const chunk = (type: string, body: Buffer) => {
    const head = Buffer.alloc(8); head.writeUInt32BE(body.length, 0); head.write(type, 4, 'latin1');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  const row = Buffer.alloc(1 + width * 4); for (let x = 0; x < width; x++) row.set([30, 90, 200, 255], 1 + x * 4);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
}

describe('read_image reads a workspace image and hands it to the route as one PNG', () => {
  it('sends a PNG as its own original, with the file and delivered image named in the receipt', async () => {
    const png = solidScreenshotPng(4, 3);
    const { tools } = await fixture({ 'shots/screen.png': png });
    const run = await tools.run('read_image', { path: 'shots/screen.png' });
    expect(run.status, run.output).toBe('success');
    const packet = await tools.takeOfficeVisualPacket(run, 'http', 'vision-model', true, 'conn-1');
    expect(packet?.images).toHaveLength(1);
    expect(packet!.images[0].mimeType).toBe('image/png');
    expect(Buffer.from(packet!.images[0].base64, 'base64').equals(png)).toBe(true);
    const receipt = JSON.parse(packet!.text());
    expect(receipt.read).toMatchObject({ path: 'shots/screen.png', format: 'png',
      file: { sha256: sha(png), bytes: png.length, width: 4, height: 3 }, representation: { kind: 'original', sha256: sha(png), transform: [] } });
    expect(receipt.deliveries[0]).toMatchObject({ state: 'prepared', route: 'http', model: 'vision-model',
      origin: { kind: 'workspace-image', sha256: sha(png), source_sha256: sha(png) } });
    expect(packet!.text()).not.toContain(packet!.images[0].base64);
  });

  it('converts a JPEG (orientation applied), a static WebP and a GIF\'s first frame to PNG, and says so', async () => {
    const { tools } = await fixture({ 'a.jpg': withExifOrientation(6), 'b.webp': media('plain-lossless.webp'), 'c.gif': media('two-frame-red-blue.gif') });
    const jpeg = await tools.takeOfficeVisualPacket(await tools.run('read_image', { path: 'a.jpg' }), 'http', 'm', true);
    const jpegReceipt = JSON.parse(jpeg!.text()).read;
    expect(jpegReceipt).toMatchObject({ format: 'jpeg', representation: { kind: 'derived-png' } });
    expect(jpegReceipt.representation.transform).toEqual(['decoded JPEG', 'applied EXIF orientation 6', 're-encoded as PNG']);
    expect(jpeg!.images).toHaveLength(1);

    const webp = await tools.takeOfficeVisualPacket(await tools.run('read_image', { path: 'b.webp' }), 'http', 'm', true);
    expect(JSON.parse(webp!.text()).read).toMatchObject({ format: 'webp', file: { width: 4, height: 2 }, representation: { kind: 'derived-png', transform: ['decoded static WebP', 're-encoded as PNG'] } });
    expect(pngPixel(webp!.images[0].base64)).toEqual({ width: 4, height: 2, first: [255, 0, 0, 255] });

    const gif = await tools.takeOfficeVisualPacket(await tools.run('read_image', { path: 'c.gif' }), 'http', 'm', true);
    expect(JSON.parse(gif!.text()).read).toMatchObject({ format: 'gif', frame: 1, image_frames: 2, representation: { transform: ['took frame 1 of 2', 're-encoded as PNG'] } });
    expect(pngPixel(gif!.images[0].base64).first).toEqual([255, 0, 0, 255]);
  });

  it('refuses what it cannot show, says why, and sends nothing', async () => {
    const { tools } = await fixture({ 'notes.txt': 'plain text\n', 'anim.webp': media('animated.webp'), 'broken.gif': media('truncated.gif') });
    const text = await tools.run('read_image', { path: 'notes.txt' });
    expect(text.status).toBe('failed');
    expect(text.output).toMatch(/not a PNG, JPEG, WebP or GIF image.*No image bytes were sent\. Read it with read_file if it is text\./);
    expect(await tools.takeOfficeVisualPacket(text, 'http', 'm', true)).toBeUndefined();
    const animated = await tools.run('read_image', { path: 'anim.webp' });
    expect(animated.status).toBe('failed');
    expect(animated.output).toContain('an animated image the local decoder cannot render. Supply a still PNG or JPEG copy. No image bytes were sent.');
    expect(await tools.takeOfficeVisualPacket(animated, 'http', 'm', true)).toBeUndefined();
    const broken = await tools.run('read_image', { path: 'broken.gif' });
    expect(broken.output).toMatch(/its image data is damaged or incomplete/);
    const missing = await tools.run('read_image', { path: 'nope.png' });
    expect(missing.status).toBe('failed');
  });

  it('needs Read, and takes exactly a path', async () => {
    const png = solidScreenshotPng(2, 2);
    const noRead = await fixture({ 'a.png': png }, ['write']);
    expect(noRead.tools.specs().some(spec => spec.function.name === 'read_image')).toBe(false);
    expect((await noRead.tools.run('read_image', { path: 'a.png' })).status).toBe('refused');
    const { tools } = await fixture({ 'a.png': png });
    expect(tools.specs().some(spec => spec.function.name === 'read_image')).toBe(true);
    expect((await tools.run('read_image', { path: 'a.png', asset_id: 'content-1' })).status).toBe('failed');
    expect((await tools.run('read_image', {})).status).toBe('failed');
  });

  it('does not read outside the working folder', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-read-image-outside-'));
    cleanup.push(outside);
    await fs.writeFile(path.join(outside, 'secret.png'), solidScreenshotPng(2, 2));
    const { tools } = await fixture({ 'a.png': solidScreenshotPng(2, 2) });
    const run = await tools.run('read_image', { path: path.join(outside, 'secret.png') });
    expect(run.status).not.toBe('success');
    expect(await tools.takeOfficeVisualPacket(run, 'http', 'm', true)).toBeUndefined();
  });

  it.each([undefined, false])('sends read_image with vision mark %s until the route refuses image input', async vision => {
    const png = solidScreenshotPng(3, 3);
    const { root } = await fixture({ 'a.png': png, 'b.png': solidScreenshotPng(4, 4) });
    const wire: string[] = [];
    const backend = new OpenAICompatBackend({
      id: 'dev', name: 'Dev', role: 'senior-dev', skill: '', model: 'fixture-model', systemPrompt: 'Read images.',
      provider: { providerId: 'roam', apiKeySecretName: 'ROAM_API_KEY' },
      workingDirectory: root, allowedTools: ['read'], autoApprove: true,
    }, async (_url, init) => {
      wire.push(init.body);
      const request = wire.length;
      if (request === 2) return { ok: false, status: 400, text: async () => 'image_url: unknown variant' };
      const message = request === 1 || request === 3 ? {
        role: 'assistant', content: null, tool_calls: [{ id: `read-${request}`, type: 'function', function: {
          name: 'read_image', arguments: JSON.stringify({ path: request === 1 ? 'a.png' : 'b.png' }),
        } }],
      } : { role: 'assistant', content: 'Done.' };
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message }] }) };
    }, undefined, undefined, undefined, { declaredMediaCapability: () => vision, onBeforeMediaEgress: async () => {} });
    const tools = (backend as unknown as { tools: WorkspaceTools }).tools;
    tools.useOfficeVisualDelivery(new OfficeVisualDelivery((tools as unknown as { contentAssets: never }).contentAssets, new OfficeRenderPureHost(previewWorker)));
    try {
      await backend.start({ ROAM_API_KEY: 'fixture-only-key' });
      await new Promise<void>(resolve => {
        const off = backend.onEvent(event => { if (event.kind === 'turn_complete') { off(); resolve(); } });
        backend.sendUserTurn('Read the workspace images.');
      });
      expect(wire).toHaveLength(4);
      expect(wire[1]).toContain(`data:image/png;base64,${png.toString('base64')}`);
      expect(wire[2]).not.toContain('"type":"image_url"');
      expect(wire[3]).not.toContain('"type":"image_url"');
      const result = JSON.parse(wire[3]).messages.findLast((message: { role: string }) => message.role === 'tool');
      expect(JSON.parse(result.content)).toMatchObject({ read: { path: 'b.png' }, deliveries: [{
        state: 'omitted', reason: expect.stringContaining('The selected route already refused image input.'),
      }] });
    } finally {
      await backend.stop();
    }
  });

  it('omits the image when the file changes before submission', async () => {
    const { root, tools } = await fixture({ 'a.png': solidScreenshotPng(3, 3) });
    const run = await tools.run('read_image', { path: 'a.png' });
    await fs.writeFile(path.join(root, 'a.png'), solidScreenshotPng(5, 5));
    const changed = await tools.takeOfficeVisualPacket(run, 'claude', 'm', true);
    expect(changed!.images).toEqual([]);
    expect(JSON.parse(changed!.text()).deliveries[0]).toMatchObject({ state: 'omitted', reason: expect.stringMatching(/source version or access changed/) });
  });

  // Codex's audit of e873fe5b, F1: a processable image larger than the download cap is kept, and its bounded transport
  // preview is what goes out.
  it('keeps a valid PNG larger than 10 MiB and sends its bounded preview', async () => {
    const large = storedPng(1800, 1800);
    expect(large.length).toBeGreaterThan(10 * 1024 * 1024);
    const { tools } = await fixture({ 'big.png': large });
    const run = await tools.run('read_image', { path: 'big.png' });
    expect(run.status, run.output).toBe('success');
    const packet = await tools.takeOfficeVisualPacket(run, 'http', 'm', true);
    expect(packet!.images).toHaveLength(1);
    const delivery = JSON.parse(packet!.text()).deliveries[0];
    expect(delivery).toMatchObject({ state: 'prepared', origin: { kind: 'workspace-image', bytes: large.length, width: 1800, height: 1800 } });
    expect(packet!.images[0].byteLength).toBeLessThan(large.length);
    expect(pngPixel(packet!.images[0].base64).first).toEqual([30, 90, 200, 255]);
  });

  // Codex's audit of e873fe5b, F2: the receipt never carries an absolute local path.
  it('names the file relative to the working folder, or by name and location outside it, never by an absolute path', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-read-image-extra-'));
    cleanup.push(outside);
    await fs.writeFile(path.join(outside, 'diagram.png'), solidScreenshotPng(2, 2));
    const { root } = await fixture({ 'shots/screen.png': solidScreenshotPng(3, 2) });
    // The additional read root is the constructor's (configured scope), as the extension supplies it.
    const tools = new WorkspaceTools(root, new Set(['read']), 'dev', undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, [outside]);
    tools.useOfficeVisualDelivery(new OfficeVisualDelivery((tools as unknown as { contentAssets: never }).contentAssets, new OfficeRenderPureHost(previewWorker)));
    tools.useImageDecoder({ wasmFile: DEV_WASM });
    const inside = await tools.takeOfficeVisualPacket(await tools.run('read_image', { path: path.join(root, 'shots', 'screen.png') }), 'http', 'm', true);
    expect(JSON.parse(inside!.text()).read).toMatchObject({ path: 'shots/screen.png' });
    expect(inside!.text()).not.toContain(root);
    const external = await tools.run('read_image', { path: path.join(outside, 'diagram.png') });
    expect(external.status, external.output).toBe('success');
    const packet = await tools.takeOfficeVisualPacket(external, 'http', 'm', true);
    const read = JSON.parse(packet!.text()).read;
    expect(read).toMatchObject({ file_name: 'diagram.png', location: 'an additional read root' });
    expect(read).not.toHaveProperty('path');
    expect(packet!.text()).not.toContain(outside);
    expect(packet!.images).toHaveLength(1);
  });

  // Slice A2: read_image({asset_id}).
  it('reads a temporary image asset this agent holds, as an asset-image bound to the source asset', async () => {
    const { tools } = await fixture({});
    const store = (tools as unknown as { contentAssets: { storeImage(bytes: Uint8Array, kind: string, mime: string, owner: string): Promise<{ assetId: string }> } }).contentAssets;
    const gif = media('two-frame-red-blue.gif');
    const held = await store.storeImage(gif, 'tool-result', 'image/gif', 'dev');
    const run = await tools.run('read_image', { asset_id: held.assetId });
    expect(run.status, run.output).toBe('success');
    const packet = await tools.takeOfficeVisualPacket(run, 'codex', 'm', true);
    expect(packet!.images).toHaveLength(1);
    const receipt = JSON.parse(packet!.text());
    expect(receipt.read).toMatchObject({ asset_id: held.assetId, format: 'gif', frame: 1, image_frames: 2, file: { sha256: sha(gif), bytes: gif.length } });
    expect(receipt.deliveries[0]).toMatchObject({ state: 'prepared', origin: { kind: 'asset-image', source_sha256: sha(gif) } });
    expect(pngPixel(packet!.images[0].base64).first).toEqual([255, 0, 0, 255]);
  });

  it('refuses an asset this agent does not hold, and an image asset with provenance goes to delivery as it is', async () => {
    const { tools } = await fixture({ 'a.png': solidScreenshotPng(2, 2) });
    expect((await tools.run('read_image', { asset_id: 'content-999' })).status).toBe('refused');
    const first = await tools.takeOfficeVisualPacket(await tools.run('read_image', { path: 'a.png' }), 'http', 'm', true);
    const workspaceImage = JSON.parse(first!.text()).deliveries[0].asset_id;
    const again = await tools.run('read_image', { asset_id: workspaceImage });
    const packet = await tools.takeOfficeVisualPacket(again, 'http', 'm', true);
    expect(JSON.parse(packet!.text()).deliveries[0]).toMatchObject({ asset_id: workspaceImage, origin: { kind: 'workspace-image' } });
    expect(packet!.images).toHaveLength(1);
  });

  it('omits the image when the source asset no longer holds the bytes it was read from', async () => {
    const { tools } = await fixture({});
    const store = (tools as unknown as { contentAssets: { storeImage(bytes: Uint8Array, kind: string, mime: string, owner: string): Promise<{ assetId: string }>; assets: Map<string, { path: string }> } }).contentAssets;
    const held = await store.storeImage(solidScreenshotPng(3, 3), 'tool-result', 'image/png', 'dev');
    const run = await tools.run('read_image', { asset_id: held.assetId });
    await fs.writeFile(store.assets.get(held.assetId)!.path, solidScreenshotPng(4, 4));
    const packet = await tools.takeOfficeVisualPacket(run, 'http', 'm', true);
    expect(packet!.images).toEqual([]);
    expect(JSON.parse(packet!.text()).deliveries[0]).toMatchObject({ state: 'omitted' });
  });

  it('takes exactly one of path and asset_id', async () => {
    const { tools } = await fixture({ 'a.png': solidScreenshotPng(2, 2) });
    const both = await tools.run('read_image', { path: 'a.png', asset_id: 'content-1' });
    expect(both.status).toBe('failed');
    expect(both.output).toMatch(/exactly one of path .* or asset_id/);
    expect((await tools.run('read_image', { asset_id: '' })).status).toBe('failed');
  });

  it('counts as a read, so the image file can be replaced whole afterwards', async () => {
    const { root, tools } = await fixture({ 'a.png': solidScreenshotPng(2, 2) }, ['read', 'write']);
    await tools.run('read_image', { path: 'a.png' });
    const replaced = await tools.run('write_file', { path: 'a.png', content: 'now text' });
    expect(replaced.status, replaced.output).toBe('success');
    expect(await fs.readFile(path.join(root, 'a.png'), 'utf8')).toBe('now text');
  });
});
