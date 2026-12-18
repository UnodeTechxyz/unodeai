/*---------------------------------------------------------------------------------------------
 *  UnodeAi - the host side of container recordings (v0.9.111, slice D, design §6)
 *
 *  Each inspection or split runs in a one-shot worker with a heap limit and a time limit, so a hostile or huge file can
 *  stop only its own worker. The worker gets a copy of the captured bytes and nothing else.
 *--------------------------------------------------------------------------------------------*/

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { CONTENT_ASSET_PARSE_TIMEOUT_MS, workerHeapMb } from '../content/ContentAssetStore';
import type { ContainerAudio, ContainerAudioError, ContainerAudioFormat, ContainerAudioPart } from './ContainerAudio';
import type { ContainerAudioReply, ContainerAudioRequest } from './ContainerAudioWorker';

/**
 * Codex's audit of 9d087c22, N2: the existing untrusted-document worker policy. The worker is ended only when it shows
 * no sign of progress (its heartbeat) for the stall period, after a first window that grows with the input; Stop
 * ends it at once. A slow split that keeps progressing is never cut off.
 */
export function containerAudioStallMs(): number {
  // Read when a worker starts, never at module load: ContentAssetStore -> TranscriptionInput -> this module -> ContentAssetStore
  // is a cycle, and a module-level copy could be read before ContentAssetStore has set it.
  return CONTENT_ASSET_PARSE_TIMEOUT_MS;
}
export type ContainerAudioHostCode = ContainerAudioError['code'] | 'worker-unavailable' | 'worker-failed' | 'timeout' | 'cancelled';
export class ContainerAudioHostError extends Error {
  constructor(readonly code: ContainerAudioHostCode) { super(code); }
}

/** The worker script: out/content in the bundle, beside this module under tsc, out/media from a test of src/. */
export function containerAudioWorkerScript(): string | undefined {
  const name = 'ContainerAudioWorker.js';
  return [join(__dirname, 'content', name), join(__dirname, name), join(resolve(__dirname, '..', '..'), 'out', 'media', name)].find(existsSync);
}

export interface ContainerAudioHostOptions { signal?: AbortSignal; workerScript?: string; /** Tests: the stall period. */ stallMs?: number }

async function run(request: ContainerAudioRequest, options: ContainerAudioHostOptions): Promise<Extract<ContainerAudioReply, { ok: true }>> {
  if (options.signal?.aborted) throw new ContainerAudioHostError('cancelled');
  const script = options.workerScript ?? containerAudioWorkerScript();
  if (!script) throw new ContainerAudioHostError('worker-unavailable');
  // Room for the source, its packets and the parts being muxed.
  const worker = new Worker(script, { resourceLimits: { maxOldGenerationSizeMb: workerHeapMb(request.bytes.byteLength * 4) } });
  return await new Promise((resolvePromise, reject) => {
    let reply: ContainerAudioReply | undefined;
    let failed: ContainerAudioHostCode | undefined;
    const stop = (code: ContainerAudioHostCode) => { failed ??= code; void worker.terminate().catch(() => undefined); };
    const stall = options.stallMs ?? containerAudioStallMs();
    if (!(stall > 0)) { stop('worker-failed'); }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (window: number) => { if (timer) clearTimeout(timer); timer = setTimeout(() => stop('timeout'), window); };
    arm(stall + (options.stallMs === undefined ? Math.ceil(request.bytes.byteLength / (1024 * 1024)) * 1_000 : 0));
    const onAbort = () => stop('cancelled');
    options.signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('error', () => { failed ??= 'worker-failed'; });
    worker.on('message', (message: ContainerAudioReply | { progress: true }) => {
      if ('progress' in message) { if (!reply && !failed) arm(stall); return; }
      reply = message; void worker.terminate().catch(() => undefined);
    });
    worker.once('exit', () => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (reply?.ok && !failed) resolvePromise(reply);
      else reject(new ContainerAudioHostError(failed ?? (reply && !reply.ok ? reply.code : 'worker-failed')));
    });
    try { worker.postMessage(request); } catch { stop('worker-failed'); }
  });
}

/** What a container recording is, or undefined for bytes that are not one (WAV and MP3 included). */
export async function inspectContainerRecording(bytes: Buffer, options: ContainerAudioHostOptions = {}): Promise<ContainerAudio | undefined> {
  const reply = await run({ op: 'inspect', bytes: Uint8Array.from(bytes) }, options);
  return reply.op === 'inspect' && reply.audio ? reply.audio : undefined;
}

/** Which container whole bytes are, whatever their audio (see identifyContainer); undefined for anything else. */
export async function identifyContainerRecording(bytes: Buffer, options: ContainerAudioHostOptions = {}): Promise<ContainerAudioFormat | undefined> {
  const reply = await run({ op: 'identify', bytes: Uint8Array.from(bytes) }, options);
  return reply.op === 'identify' && reply.format ? reply.format : undefined;
}

/** Split a container recording into same-codec parts at packet boundaries (see splitContainerAudio). */
export async function splitContainerRecording(bytes: Buffer, split: { partSeconds: number; prerollSeconds: number; maxPartBytes: number; maxUploadSeconds?: number },
  options: ContainerAudioHostOptions = {}): Promise<ContainerAudioPart[]> {
  const reply = await run({ op: 'split', bytes: Uint8Array.from(bytes), ...split }, options);
  if (reply.op !== 'split') throw new ContainerAudioHostError('worker-failed');
  return reply.parts.map(part => ({ ...part, bytes: Buffer.from(part.bytes.buffer, part.bytes.byteOffset, part.bytes.byteLength) }));
}
