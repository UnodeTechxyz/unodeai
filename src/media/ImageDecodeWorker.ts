/*---------------------------------------------------------------------------------------------
 *  UnodeAi - the image decode worker (v0.9.111, slice 0)
 *
 *  Receives captured bytes, never a path or URL, and the WebAssembly module the host compiled from the extension's
 *  pinned WebP decoder. Network is cut off before any decoder loads. Bundled with every package (no external
 *  import, no canvas, no native module, no child process; see scripts/image-decode-worker-bundle.mjs).
 *--------------------------------------------------------------------------------------------*/

import { parentPort } from 'node:worker_threads';
import { ImageDecodeFailure } from '../office/PngDecode';
import { decodeGifFirstFrame, decodeStaticWebp } from './ImageCodecs';
import { isWasmModule, type WasmModule } from './wasm';

export interface ImageDecodeRequest {
  kind: 'webp' | 'gif';
  bytes: Uint8Array;
  memoryBudget: number;
  /** Required for WebP: compiled by the host from the pinned out/media-codecs/webp_dec.wasm. */
  wasm?: WasmModule;
}

export type ImageDecodeReply =
  | { ok: true; width: number; height: number; rgba: Uint8Array; imageFrames?: number }
  | { ok: false; code: 'invalid-image' | 'unsupported-image' | 'out-of-memory' | 'decoder-unavailable' };

// The decoders never need the network; jSquash would otherwise fetch its WASM when no module is given.
(globalThis as { fetch?: unknown }).fetch = () => { throw new Error('The image decode worker has no network.'); };

async function handle(request: ImageDecodeRequest): Promise<ImageDecodeReply> {
  try {
    if (request.kind === 'webp') {
      if (!isWasmModule(request.wasm)) return { ok: false, code: 'decoder-unavailable' };
      const decoded = await decodeStaticWebp(request.bytes, request.wasm, request.memoryBudget);
      return { ok: true, ...decoded };
    }
    if (request.kind === 'gif') {
      const decoded = await decodeGifFirstFrame(request.bytes, request.memoryBudget);
      return { ok: true, ...decoded };
    }
    return { ok: false, code: 'invalid-image' };
  } catch (error) {
    return { ok: false, code: error instanceof ImageDecodeFailure ? error.code : 'invalid-image' };
  }
}

parentPort?.on('message', (request: ImageDecodeRequest) => {
  void handle(request).then((reply) => {
    parentPort!.postMessage(reply, reply.ok ? [reply.rgba.buffer as ArrayBuffer] : []);
  });
});
