/**
 * v0.9.111 (S-A/Q3 design §3): the S-A test-host qualification scope, directly. Its wiring through activation is in
 * src/__tests__/ActivatedExtension.flows.test.ts; the backend's use of its reader in NativeImagePresence.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { createSyntheticQualificationScope, SYNTHETIC_NATIVE_IMAGE_RUNTIME, SYNTHETIC_QUALIFICATION_LABEL } from '../NativeImageTestQualification';
import { nativeImageAvailability, nativeImageQualificationRecord } from '../NativeImageQualification';

const CANDIDATE = 'b'.repeat(40);
const request = { runId: 'sa-run-1', memberId: 'native-member', candidate: CANDIDATE };
const pinned = { version: SYNTHETIC_NATIVE_IMAGE_RUNTIME.version, platform: SYNTHETIC_NATIVE_IMAGE_RUNTIME.platform, sha256: SYNTHETIC_NATIVE_IMAGE_RUNTIME.sha256 };

describe('the S-A synthetic qualification scope', () => {
  it('is the exact pinned tuple, Code Mode only', () => {
    expect(SYNTHETIC_NATIVE_IMAGE_RUNTIME).toEqual({ version: '0.171.0-alpha.13.2', platform: 'win32-x64',
      sha256: '3b0b6d91b32a43b6e708a200445a7dff190b0116009ca29c3bca3623a1bbb69e', contract: 'unode-native-image-presence-v1', exposures: ['code-mode'] });
  });

  it('is issued only in a test host, and only for a run, a member and a full candidate commit', () => {
    expect(() => createSyntheticQualificationScope(request, () => false)).toThrow(/only in an extension test host/);
    for (const bad of [{ ...request, runId: '' }, { ...request, memberId: undefined }, { ...request, candidate: 'b433b40a' }, { ...request, candidate: 'B'.repeat(40) }, {}]) {
      expect(() => createSyntheticQualificationScope(bad as never, () => true), JSON.stringify(bad)).toThrow(/needs a run id/);
    }
  });

  it('answers the pinned runtime with Code Mode, and every other runtime exactly as the shipped record does', () => {
    const scope = createSyntheticQualificationScope(request, () => true);
    expect(scope.reader(pinned)).toEqual({ available: true, exposures: ['code-mode'] });
    expect(scope.reader({ ...pinned, sha256: pinned.sha256.toUpperCase() })).toEqual({ available: true, exposures: ['code-mode'] });
    for (const other of [{ ...pinned, sha256: 'c'.repeat(64) }, { ...pinned, version: '0.171.0-alpha.13.3' }, { ...pinned, platform: 'darwin-arm64' }]) {
      expect(scope.reader(other), JSON.stringify(other)).toEqual(nativeImageAvailability(other));
    }
    expect(scope.syntheticAnswers).toBe(2);
  });

  it('answers as the shipped record once disposed, or once the host is no longer a test host', () => {
    let test = true;
    const scope = createSyntheticQualificationScope(request, () => test);
    test = false;
    expect(scope.live()).toBe(false);
    expect(scope.reader(pinned)).toEqual(nativeImageAvailability(pinned));
    test = true;
    scope.dispose();
    expect(scope.reader(pinned)).toEqual(nativeImageAvailability(pinned));
    expect(scope.syntheticAnswers).toBe(0);
  });

  it('labels its provenance as synthetic, never as qualification evidence, and leaves the shipped record empty', () => {
    const before = JSON.stringify(nativeImageQualificationRecord());
    const scope = createSyntheticQualificationScope(request, () => true);
    scope.reader(pinned);
    expect(scope.provenance).toMatchObject({ kind: 'synthetic-test-host', runId: 'sa-run-1', memberId: 'native-member', candidate: CANDIDATE,
      qualificationEvidence: false, label: SYNTHETIC_QUALIFICATION_LABEL, injected: { exposures: ['code-mode'] } });
    expect(SYNTHETIC_QUALIFICATION_LABEL).toBe('S-A synthetic qualification — not a qualified runtime');
    expect(JSON.stringify(nativeImageQualificationRecord())).toBe(before);
    expect(nativeImageQualificationRecord().qualified).toEqual([]);
  });
});
