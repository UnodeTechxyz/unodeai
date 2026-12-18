/*---------------------------------------------------------------------------------------------
 *  UnodeAi - the S-A test-host qualification scope (v0.9.111, Codex's S-A/Q3 design §3; presence-only design §3.6)
 *
 *  S-A runs one native image through the real member, collector, preview and save path in an extension test
 *  host. The shipped record qualifies no runtime, so the fixture needs one exact, explicitly synthetic answer to "does
 *  this runtime and exposure have qualification?". Nothing else changes: selection, Plan and Off, trust, grants, request
 *  limits and the image collector all decide as they do in production.
 *
 *  A scope is issued only by the activated extension in ExtensionMode.Test (the caller checks that), for one member and
 *  one fixture run. Its reader is consulted again at every use: once the scope is disposed, or outside Test mode, it
 *  answers exactly as the shipped record does. It matches only the pinned tuple below, never "any runtime". Nothing is
 *  persisted, and the shipped record is never changed.
 *--------------------------------------------------------------------------------------------*/

import { NATIVE_IMAGE_CONTRACT, nativeImageAvailability, type NativeImageAvailability, type NativeImageExposure,
  type NativeImageRuntime } from './NativeImageQualification';

/** The only runtime the S-A fixture may be given (design §3.2): the binary every signed-in S-D run used. */
export const SYNTHETIC_NATIVE_IMAGE_RUNTIME = Object.freeze({
  version: '0.171.0-alpha.13.2',
  platform: 'win32-x64',
  sha256: '3b0b6d91b32a43b6e708a200445a7dff190b0116009ca29c3bca3623a1bbb69e',
  contract: NATIVE_IMAGE_CONTRACT,
  exposures: Object.freeze(['code-mode'] as NativeImageExposure[]),
});

/** Every notice and record the fixture produces carries this label. */
export const SYNTHETIC_QUALIFICATION_LABEL = 'S-A synthetic qualification — not a qualified runtime';

export interface SyntheticQualificationProvenance {
  kind: 'synthetic-test-host';
  runId: string;
  memberId: string;
  candidate: string;
  injected: { version: string; platform: string; sha256: string; contract: string; exposures: readonly NativeImageExposure[] };
  qualificationEvidence: false;
  label: string;
}

export interface SyntheticQualificationScope {
  readonly memberId: string;
  readonly provenance: SyntheticQualificationProvenance;
  /** The member's qualification reader: the synthetic answer for the pinned tuple while live in a test host, else the shipped one. */
  reader(runtime: NativeImageRuntime): NativeImageAvailability;
  /** How many times the reader gave the synthetic answer; evidence for the fixture, not a qualification. */
  readonly syntheticAnswers: number;
  live(): boolean;
  dispose(): void;
}

const text = (value: unknown) => (typeof value === 'string' && value.length > 0 && value.length <= 200 ? value : undefined);

/**
 * A scope for one fixture member. `isTestHost` is the activated extension's own mode check, consulted at every answer;
 * undefined fields make issuing fail before anything is created.
 */
export function createSyntheticQualificationScope(request: { runId: unknown; memberId: unknown; candidate: unknown },
  isTestHost: () => boolean): SyntheticQualificationScope {
  const runId = text(request.runId); const memberId = text(request.memberId); const candidate = text(request.candidate);
  if (!runId || !memberId || !candidate || !/^[0-9a-f]{40}$/.test(candidate)) throw new Error('A synthetic qualification scope needs a run id, a member id and the full candidate commit.');
  if (!isTestHost()) throw new Error('A synthetic qualification scope exists only in an extension test host.');
  const tuple = SYNTHETIC_NATIVE_IMAGE_RUNTIME;
  let disposed = false; let synthetic = 0;
  const provenance: SyntheticQualificationProvenance = Object.freeze({ kind: 'synthetic-test-host', runId, memberId, candidate,
    injected: Object.freeze({ version: tuple.version, platform: tuple.platform, sha256: tuple.sha256, contract: tuple.contract, exposures: [...tuple.exposures] }),
    qualificationEvidence: false, label: SYNTHETIC_QUALIFICATION_LABEL });
  const live = () => !disposed && isTestHost();
  return {
    memberId, provenance,
    get syntheticAnswers() { return synthetic; },
    live,
    reader(runtime) {
      const exact = runtime.version === tuple.version && runtime.platform === tuple.platform && runtime.sha256.toLowerCase() === tuple.sha256;
      if (!live() || !exact || tuple.contract !== NATIVE_IMAGE_CONTRACT) return nativeImageAvailability(runtime);
      synthetic++;
      return { available: true, exposures: [...tuple.exposures] };
    },
    dispose() { disposed = true; },
  };
}
