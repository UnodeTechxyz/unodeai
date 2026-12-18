import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join } from 'node:path';

// v0.9.111 slice 0: static WebP and first-frame GIF decoding in a pure worker, with libwebp's decoder as the one
// WebAssembly file the extension ships. The worker bundles its packages, imports no canvas or native module and
// never owns a child process; the WASM file is copied unchanged and held to its pinned hash.
export const IMAGE_DECODE_WORKER_ENTRY = 'src/media/ImageDecodeWorker.ts';
export const WEBP_DECODER_WASM = {
  source: 'node_modules/@jsquash/webp/codec/dec/webp_dec.wasm',
  target: 'out/media-codecs/webp_dec.wasm',
  sha256: '30fb52fa2a80166d25ba7debf902218904ba1f05ccce9f959f722beff9e2f344',
};

export function assertImageDecodeWorkerBundleGraph(metafile) {
  const outputs = Object.values(metafile.outputs).filter(output => output.entryPoint?.replaceAll('\\', '/').endsWith(IMAGE_DECODE_WORKER_ENTRY));
  assert.equal(outputs.length, 1, 'The image decode worker must have one entry');
  const inputs = Object.keys(outputs[0].inputs).map(input => input.replaceAll('\\', '/'));
  for (const input of inputs) assert(!/\.node$|(?:^|\/)@napi-rs\/|(?:^|\/)canvas\//i.test(input), `The image decode worker must not bundle native/canvas inputs: ${input}`);
  assert(inputs.some(input => /node_modules\/@jsquash\/webp\/decode\.js$/.test(input)), 'The image decode worker must bundle the jSquash WebP decoder');
  assert(inputs.some(input => /node_modules\/gifuct-js\//.test(input)), 'The image decode worker must bundle gifuct-js');
  for (const imported of outputs[0].imports) {
    assert(!imported.external || isBuiltin(imported.path), `Image decode worker runtime packages must be bundled: ${imported.path}`);
    assert(!/^(?:node:)?child_process$/.test(imported.path), 'The image decode worker must never own a child process');
  }
}

export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** Copy the pinned WebP decoder into out/, refusing a file whose bytes are not the pinned ones. */
export function copyWebpDecoderWasm(root = process.cwd()) {
  const source = join(root, WEBP_DECODER_WASM.source);
  assert.equal(sha256File(source), WEBP_DECODER_WASM.sha256, 'The installed @jsquash/webp decoder is not the pinned build');
  const target = join(root, WEBP_DECODER_WASM.target);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
  assert.equal(sha256File(target), WEBP_DECODER_WASM.sha256, 'The copied WebP decoder does not match the pinned build');
  return target;
}
