/*---------------------------------------------------------------------------------------------
 *  UnodeAi - the container audio worker (v0.9.111, slice D, design §6)
 *
 *  Receives captured bytes, never a path or URL, and inspects or splits one recording in an MP4/M4A, WebM, Ogg or FLAC
 *  container with Mediabunny. The network is cut off before anything loads. Bundled with every package (no external
 *  import, no native module, no child process; see scripts/container-audio-worker-bundle.mjs).
 *--------------------------------------------------------------------------------------------*/

import { parentPort } from 'node:worker_threads';
import { ContainerAudioError, identifyContainer, inspectContainerAudio, splitContainerAudio, type ContainerAudio, type ContainerAudioFormat, type ContainerAudioPart } from './ContainerAudio';

export type ContainerAudioRequest =
  | { op: 'inspect'; bytes: Uint8Array }
  | { op: 'identify'; bytes: Uint8Array }
  | { op: 'split'; bytes: Uint8Array; partSeconds: number; prerollSeconds: number; maxPartBytes: number; maxUploadSeconds?: number };

export type ContainerAudioReply =
  | { ok: true; op: 'inspect'; audio: ContainerAudio | null }
  | { ok: true; op: 'identify'; format: ContainerAudioFormat | null }
  | { ok: true; op: 'split'; parts: Array<Omit<ContainerAudioPart, 'bytes'> & { bytes: Uint8Array }> }
  | { ok: false; code: ContainerAudioError['code'] };

(globalThis as { fetch?: unknown }).fetch = () => { throw new Error('The container audio worker has no network.'); };
// Mediabunny reports tracks it skips (a video codec, for example) on the console; the host does not read the console.
console.warn = () => undefined;

/** The worker's heartbeat while it works: the host ends it only after a stall without one (or on Stop). */
const HEARTBEAT_MS = 2_000;

async function handle(request: ContainerAudioRequest): Promise<ContainerAudioReply> {
  const bytes = Buffer.from(request.bytes.buffer, request.bytes.byteOffset, request.bytes.byteLength);
  try {
    if (request.op === 'inspect') return { ok: true, op: 'inspect', audio: (await inspectContainerAudio(bytes)) ?? null };
    if (request.op === 'identify') return { ok: true, op: 'identify', format: (await identifyContainer(bytes)) ?? null };
    const parts = await splitContainerAudio(bytes, request);
    return { ok: true, op: 'split', parts: parts.map(part => ({ ...part, bytes: new Uint8Array(part.bytes) })) };
  } catch (error) {
    return { ok: false, code: error instanceof ContainerAudioError ? error.code : 'damaged' };
  }
}

parentPort?.on('message', (request: ContainerAudioRequest) => {
  const heartbeat = setInterval(() => parentPort!.postMessage({ progress: true }), HEARTBEAT_MS);
  void handle(request).then(reply => {
    clearInterval(heartbeat);
    const transfer = reply.ok && reply.op === 'split' ? reply.parts.map(part => part.bytes.buffer as ArrayBuffer) : [];
    parentPort!.postMessage(reply, transfer);
  });
});
