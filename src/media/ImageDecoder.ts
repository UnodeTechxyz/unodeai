/*---------------------------------------------------------------------------------------------
 *  UnodeAi - the host side of static WebP and first-frame GIF decoding (v0.9.111, slice 0)
 *
 *  The WebP decoder's WebAssembly comes only from the extension's own out/media-codecs/webp_dec.wasm, held to its
 *  pinned SHA-256 before it is compiled; it is never fetched or read from node_modules in a package. Each decode
 *  runs in a one-shot worker with a heap limit and a time limit, so a hostile file can stop only its own worker.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { workerHeapMb } from '../content/ContentAssetStore';
import type { ImageDecodeReply, ImageDecodeRequest } from './ImageDecodeWorker';
import { wasm, type WasmModule } from './wasm';

/** libwebp's decoder from @jsquash/webp 1.5.0 (codec/dec/webp_dec.wasm), copied unchanged by the build. */
export const WEBP_DECODER_WASM_SHA256 = '30fb52fa2a80166d25ba7debf902218904ba1f05ccce9f959f722beff9e2f344';
export const WEBP_DECODER_WASM_FILE = join('media-codecs', 'webp_dec.wasm');
export const IMAGE_DECODE_TIMEOUT_MS = 20_000;

export type ImageDecodeCode = Extract<ImageDecodeReply, { ok: false }>['code'] | 'decode-timeout' | 'decode-worker-failed' | 'cancelled';
export class ImageDecodeError extends Error {
  constructor(public readonly code: ImageDecodeCode) { super(code); }
}

/** The worker script: out/content in the bundle, beside this module under tsc, out/media from a test of src/. */
export function imageDecodeWorkerScript(): string | undefined {
  const name = 'ImageDecodeWorker.js';
  return [join(__dirname, 'content', name), join(__dirname, name), join(resolve(__dirname, '..', '..'), 'out', 'media', name)].find(existsSync);
}

/** The packaged decoder file: out/media-codecs/webp_dec.wasm, whichever layout this module runs from. */
export function webpDecoderWasmPath(): string | undefined {
  // esbuild inlines this module into out/extension.js (__dirname = out); tsc keeps it under out/media.
  return [join(__dirname, WEBP_DECODER_WASM_FILE), join(resolve(__dirname, '..'), WEBP_DECODER_WASM_FILE)].find(existsSync);
}

const compiled = new Map<string, Promise<WasmModule>>();

/** The pinned decoder, compiled once per file. A file whose bytes are not the pinned ones is never compiled. */
export function webpDecoderModule(file = webpDecoderWasmPath()): Promise<WasmModule> {
  if (!file) return Promise.reject(new ImageDecodeError('decoder-unavailable'));
  let module = compiled.get(file);
  if (!module) {
    module = (async () => {
      const bytes = readFileSync(file);
      if (createHash('sha256').update(bytes).digest('hex') !== WEBP_DECODER_WASM_SHA256) throw new ImageDecodeError('decoder-unavailable');
      return await wasm.compile(bytes);
    })();
    module.catch(() => compiled.delete(file));
    compiled.set(file, module);
  }
  return module;
}

export interface ImageDecodeOptions {
  memoryBudget: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Tests: the worker script and the WebAssembly file to use. */
  workerScript?: string;
  wasmFile?: string;
}

export interface DecodedImage { width: number; height: number; rgba: Uint8Array; imageFrames?: number }

/** Decode captured WebP or GIF bytes in a one-shot worker. */
export async function decodeImage(kind: 'webp' | 'gif', bytes: Uint8Array, options: ImageDecodeOptions): Promise<DecodedImage> {
  if (options.signal?.aborted) throw new ImageDecodeError('cancelled');
  const script = options.workerScript ?? imageDecodeWorkerScript();
  if (!script) throw new ImageDecodeError('decoder-unavailable');
  const wasm = kind === 'webp' ? await webpDecoderModule(options.wasmFile ?? webpDecoderWasmPath()) : undefined;
  const heapMb = workerHeapMb(Math.max(bytes.byteLength, options.memoryBudget));
  const worker = new Worker(script, { resourceLimits: { maxOldGenerationSizeMb: heapMb } });
  return await new Promise<DecodedImage>((resolvePromise, reject) => {
    let reply: ImageDecodeReply | undefined;
    let failed: ImageDecodeCode | undefined;
    const stop = (code: ImageDecodeCode) => { failed ??= code; void worker.terminate().catch(() => undefined); };
    const timer = setTimeout(() => stop('decode-timeout'), options.timeoutMs ?? IMAGE_DECODE_TIMEOUT_MS);
    const onAbort = () => stop('cancelled');
    options.signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('error', () => { failed ??= 'decode-worker-failed'; });
    worker.once('message', (message: ImageDecodeReply) => { reply = message; void worker.terminate().catch(() => undefined); });
    worker.once('exit', () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (reply?.ok && !failed) resolvePromise({ width: reply.width, height: reply.height, rgba: reply.rgba, ...(reply.imageFrames !== undefined ? { imageFrames: reply.imageFrames } : {}) });
      else reject(new ImageDecodeError(failed ?? (reply && !reply.ok ? reply.code : 'decode-worker-failed')));
    });
    const request: ImageDecodeRequest = { kind, bytes: Uint8Array.from(bytes), memoryBudget: options.memoryBudget, ...(wasm ? { wasm } : {}) };
    try { worker.postMessage(request); } catch { stop('decode-worker-failed'); }
  });
}
