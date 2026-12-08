/*---------------------------------------------------------------------------------------------
 *  UnodeAi - which Codex runtimes may offer native image generation (v0.9.111, presence-only design of 2026-11-28 §3.5)
 *
 *  Native image generation is offered only when the selected Codex binary matches, by version, platform and SHA-256, a
 *  runtime that passed every row of the current contract, and only through an exposure (direct function call or Code
 *  Mode) listed for it. The record ships with the extension (native-image-qualification.json). A runtime that is not
 *  listed is unavailable, with its reason; nothing falls back to a paid API. Evaluations under an earlier contract are
 *  kept as history only and never satisfy the current one.
 *--------------------------------------------------------------------------------------------*/

import record from './native-image-qualification.json';

/** The qualification contract (presence-only). An R7 (per-call guard) evaluation does not satisfy it. */
export const NATIVE_IMAGE_CONTRACT = 'unode-native-image-presence-v1';
export const NATIVE_IMAGE_QUALIFICATION_ROWS = ['P-Presence', 'P-Off', 'P-Permission', 'P-Accounting', 'P-Accept', 'P-Output'] as const;
export type NativeImageQualificationRow = typeof NATIVE_IMAGE_QUALIFICATION_ROWS[number];
/** How the model reaches the image tool: as a direct function call, or from inside Code Mode (functions.exec). */
export type NativeImageExposure = 'direct' | 'code-mode';

export interface NativeImageRuntime { version: string; platform: string; sha256: string }
export interface QualifiedNativeImageRuntime extends NativeImageRuntime { exposures: NativeImageExposure[] }
export interface EvaluatedNativeImageRuntime extends NativeImageRuntime {
  evaluatedOn: string;
  result: 'qualified' | 'unavailable';
  rows: Record<NativeImageQualificationRow, string>;
}
export interface QualificationRecord {
  schema: string;
  contract: string;
  qualified: QualifiedNativeImageRuntime[];
  evaluated: EvaluatedNativeImageRuntime[];
  /** Evaluations under earlier contracts, as recorded then. They are history: nothing reads them for availability. */
  historical: Array<{ contract: string; evaluated: unknown[] }>;
}

const qualification = record as QualificationRecord;

export type NativeImageAvailability =
  | { available: true; exposures: readonly NativeImageExposure[] }
  | { available: false; reason: 'not-qualified'; evaluated?: EvaluatedNativeImageRuntime }
  | { available: false; reason: 'unverified-version' };

const sameRuntime = (entry: NativeImageRuntime, runtime: NativeImageRuntime, sha: string) =>
  entry.version === runtime.version && entry.platform === runtime.platform && entry.sha256 === sha;

/** Whether this exact Codex binary passed every qualification row for the current contract, and through which exposures. */
export function nativeImageAvailability(runtime: NativeImageRuntime): NativeImageAvailability {
  return nativeImageAvailabilityIn(qualification, runtime);
}

/**
 * The same answer from a given record. A record of another contract qualifies nothing, whatever it lists (Codex's audit
 * of e817f86e, N2: kept under test with such a record, so the check survives a change of the shipped data).
 */
export function nativeImageAvailabilityIn(source: QualificationRecord, runtime: NativeImageRuntime): NativeImageAvailability {
  const sha = runtime.sha256.toLowerCase();
  if (source.contract !== NATIVE_IMAGE_CONTRACT) return { available: false, reason: 'unverified-version' };
  const qualified = source.qualified.find(entry => sameRuntime(entry, runtime, sha));
  if (qualified && qualified.exposures.length > 0) return { available: true, exposures: [...qualified.exposures] };
  const evaluated = source.evaluated.find(entry => sameRuntime(entry, runtime, sha));
  return evaluated ? { available: false, reason: 'not-qualified', evaluated } : { available: false, reason: 'unverified-version' };
}

/**
 * v0.9.111: why native image generation is not offered, as one sentence for Agent Builder; undefined only when a
 * runtime could qualify. This version ships no qualified runtime yet, and offers native generation to no member.
 */
export function nativeImageOfferReason(): string | undefined {
  return qualification.qualified.length === 0
    ? 'no Codex version has passed UnodeAi’s native image checks yet. To use it with your Codex version, turn native image generation on below.'
    : 'this Codex version is not yet verified for native image generation. To use it anyway, turn native image generation on below.';
}

export function nativeImageQualificationRecord(): Readonly<QualificationRecord> {
  return qualification;
}
