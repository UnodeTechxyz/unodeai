#!/usr/bin/env node
// v0.9.111 slice 0: the packaged image decoders work as packaged. Runs <root>/out/content/ImageDecodeWorker.js with
// the WebAssembly compiled from <root>/out/media-codecs/webp_dec.wasm on fixed fixtures and checks the pixels.
// scripts/package-bundle.mjs runs it against the VSIX staging folder, which has no node_modules: a worker that
// still needed a package at runtime fails here. Usage: node scripts/check-image-decoders.mjs [root]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { WEBP_DECODER_WASM } from './image-decode-worker-bundle.mjs';

const repo = resolve(fileURLToPath(new URL('..', import.meta.url)));
const fixtures = join(repo, 'src', 'media', '__tests__', 'fixtures');

export async function checkImageDecoders(root = process.cwd()) {
  const script = join(root, 'out', 'content', 'ImageDecodeWorker.js');
  const wasmFile = join(root, WEBP_DECODER_WASM.target);
  assert(existsSync(script), `missing ${script}`);
  assert(existsSync(wasmFile), `missing ${wasmFile}`);
  const wasmBytes = readFileSync(wasmFile);
  assert.equal(createHash('sha256').update(wasmBytes).digest('hex'), WEBP_DECODER_WASM.sha256, 'the packaged WebP decoder is not the pinned build');
  const wasm = await WebAssembly.compile(wasmBytes);
  const run = (kind, name) => new Promise((resolvePromise, reject) => {
    const worker = new Worker(script, { resourceLimits: { maxOldGenerationSizeMb: 64 } });
    const timer = setTimeout(() => { void worker.terminate(); reject(new Error(`${name}: timed out`)); }, 20_000);
    worker.once('error', (error) => { clearTimeout(timer); reject(error); });
    worker.once('message', (reply) => { clearTimeout(timer); void worker.terminate(); resolvePromise(reply); });
    worker.postMessage({ kind, bytes: new Uint8Array(readFileSync(join(fixtures, name))), memoryBudget: 64 * 1024 * 1024, ...(kind === 'webp' ? { wasm } : {}) });
  });
  const pixel = (reply, x, y) => Array.from(reply.rgba.subarray((y * reply.width + x) * 4, (y * reply.width + x) * 4 + 4));

  const lossless = await run('webp', 'plain-lossless.webp');
  assert.equal(lossless.ok, true, `plain-lossless.webp: ${JSON.stringify(lossless)}`);
  assert.deepEqual([lossless.width, lossless.height, pixel(lossless, 0, 0), pixel(lossless, 3, 1)], [4, 2, [255, 0, 0, 255], [0, 0, 255, 255]]);
  const canvas = await run('webp', 'static-lossless.webp');
  assert.deepEqual([canvas.ok, pixel(canvas, 0, 1)], [true, [0, 0, 255, 255]]);
  const gif = await run('gif', 'two-frame-red-blue.gif');
  assert.deepEqual([gif.ok, gif.imageFrames, pixel(gif, 1, 1)], [true, 2, [255, 0, 0, 255]]);
  const partial = await run('gif', 'partial-transparent.gif');
  assert.deepEqual([partial.ok, pixel(partial, 1, 0), pixel(partial, 0, 0)[3]], [true, [0, 255, 0, 255], 0]);
  assert.deepEqual(await run('webp', 'animated.webp'), { ok: false, code: 'unsupported-image' });
  assert.deepEqual(await run('gif', 'truncated.gif'), { ok: false, code: 'invalid-image' });
  assert.deepEqual(await run('gif', 'undefined-palette-index.gif'), { ok: false, code: 'invalid-image' });
  assert.deepEqual(await run('gif', 'frame-over-budget.gif'), { ok: false, code: 'invalid-image' });
  return { root, checked: 8 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await checkImageDecoders(resolve(process.argv[2] ?? process.cwd()));
  console.log(`Image decoders checked as packaged in ${result.root} (${result.checked} fixtures).`);
}
