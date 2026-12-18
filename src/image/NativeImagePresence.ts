/*---------------------------------------------------------------------------------------------
 *  UnodeAi - whether a Codex member's next turn has the native image tool (v0.9.111, design R7 §5.2 A)
 *
 *  The tool's presence is the first control: features.image_generation is true for a turn only when every condition
 *  holds, and false otherwise, which removes the tool from that turn. The conditions:
 *  - the member chose Codex native image generation (the reserved binding, under its existing authority);
 *  - image generation is allowed for the member now (write access in a trusted workspace; Plan mode and Off forbid it);
 *  - the launched Codex binary is a runtime qualified for the current contract, through a listed exposure.
 *  Anything unknown is false. Nothing here falls back to an API image route.
 *--------------------------------------------------------------------------------------------*/

import { nativeImageAvailability, type NativeImageAvailability, type NativeImageExposure, type NativeImageRuntime } from './NativeImageQualification';

/** What the member's own tools say about a native image now. */
export type NativeImageRequest =
  | { state: 'not-selected' }
  | { state: 'not-allowed' }
  /** `epoch` changes whenever the member's selection or the image configuration changes. */
  | { state: 'allowed'; epoch: string };

export type NativeImagePresence =
  | { enabled: true; epoch: string; exposures: readonly NativeImageExposure[];
    /** Codex's audit of a1f90731, N1: the binary this was decided for, read again while a turn holds the tool. */
    runtime: NativeImageRuntime }
  | { enabled: false; reason: 'not-selected' | 'generation-not-allowed' | 'runtime-unknown' | 'runtime-not-qualified'
    /** v0.9.111 (N-S1): a process that held the tool was replaced without its whole tree seen to stop. */
    | 'stop-unconfirmed'
    /** v0.9.111 (presence-only design §3.3): the request's limits have no room for another native image attempt now. */
    | 'request-limit' };

export function nativeImagePresence(input: {
  request: NativeImageRequest | undefined;
  /** The identity of the Codex binary this process runs; undefined when it is not known. */
  runtime: NativeImageRuntime | undefined;
  /** The qualification authority; the shipped record unless an S-A test-host scope supplies its reader (design §3.1). */
  qualification?: (runtime: NativeImageRuntime) => NativeImageAvailability;
}): NativeImagePresence {
  if (!input.request || input.request.state === 'not-selected') return { enabled: false, reason: 'not-selected' };
  if (input.request.state !== 'allowed') return { enabled: false, reason: 'generation-not-allowed' };
  if (!input.runtime) return { enabled: false, reason: 'runtime-unknown' };
  const availability = (input.qualification ?? nativeImageAvailability)(input.runtime);
  if (!availability.available) return { enabled: false, reason: 'runtime-not-qualified' };
  return { enabled: true, epoch: input.request.epoch, exposures: availability.exposures, runtime: input.runtime };
}
