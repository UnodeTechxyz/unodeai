import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  NATIVE_IMAGE_CONTRACT, NATIVE_IMAGE_QUALIFICATION_ROWS, nativeImageAvailability, nativeImageAvailabilityIn, nativeImageQualificationRecord,
} from '../NativeImageQualification';
import { nativeImagePresence } from '../NativeImagePresence';
import { codexRuntimeIdentity } from '../../backend/codexRuntimeIdentity';
import { saveHost } from '../../backend/__tests__/attachmentSaveFixtures';
import { EffectiveConnectionRegistry } from '../../routes/ConnectionRegistry';
import { ImageConnectionRegistry } from '../ImageConnectionRegistry';
import { ImageGenerationHost } from '../ImageGenerationHost';
import { CODEX_NATIVE_IMAGE_BINDING, type MediaSelection } from '../../models/MediaModelSelection';

const EVALUATED = { version: '0.171.0-alpha.13.2', platform: 'win32-x64', sha256: '3b0b6d91b32a43b6e708a200445a7dff190b0116009ca29c3bca3623a1bbb69e' };

describe('the shipped Codex native image qualification record (presence-only design §3.5)', () => {
  it('uses the presence-only contract and its rows, and qualifies no runtime yet', () => {
    const record = nativeImageQualificationRecord();
    expect(record.contract).toBe('unode-native-image-presence-v1');
    expect(record.contract).toBe(NATIVE_IMAGE_CONTRACT);
    expect([...NATIVE_IMAGE_QUALIFICATION_ROWS]).toEqual(['P-Presence', 'P-Off', 'P-Permission', 'P-Accounting', 'P-Accept', 'P-Output']);
    expect(record.qualified).toEqual([]);
    expect(record.evaluated).toEqual([]);
  });

  it('keeps the R7 evaluation as history only: it never makes the runtime evaluated or qualified under this contract', () => {
    const record = nativeImageQualificationRecord();
    expect(record.historical).toHaveLength(1);
    expect(record.historical[0].contract).toBe('unode-native-image-r7-v1');
    expect(JSON.stringify(record.historical[0].evaluated)).toContain(EVALUATED.sha256);
    expect(nativeImageAvailability(EVALUATED)).toEqual({ available: false, reason: 'unverified-version' });
  });

  it('treats any other binary, version or platform as unverified, never as qualified', () => {
    expect(nativeImageAvailability({ ...EVALUATED, sha256: '0'.repeat(64) })).toEqual({ available: false, reason: 'unverified-version' });
    expect(nativeImageAvailability({ ...EVALUATED, version: '0.172.0' })).toEqual({ available: false, reason: 'unverified-version' });
    expect(nativeImageAvailability({ ...EVALUATED, platform: 'darwin-arm64' })).toEqual({ available: false, reason: 'unverified-version' });
  });

  it('qualifies nothing from a record of another contract, even a runtime it lists (Codex’s audit of e817f86e, N2)', () => {
    const listed = { ...EVALUATED, exposures: ['code-mode' as const] };
    const record = { schema: 'unode-codex-native-image-qualification/v3', historical: [], evaluated: [], qualified: [listed] };
    expect(nativeImageAvailabilityIn({ ...record, contract: NATIVE_IMAGE_CONTRACT }, EVALUATED)).toEqual({ available: true, exposures: ['code-mode'] });
    expect(nativeImageAvailabilityIn({ ...record, contract: 'unode-native-image-r7-v1' }, EVALUATED)).toEqual({ available: false, reason: 'unverified-version' });
  });

  it('keeps the tool absent for that runtime even when every member condition holds', () => {
    expect(nativeImagePresence({ request: { state: 'allowed', epoch: 'e' }, runtime: EVALUATED }))
      .toEqual({ enabled: false, reason: 'runtime-not-qualified' });
  });
});

describe('the identity of a launched Codex binary', () => {
  it('hashes the file, reports the platform, and needs a version', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'unode-codex-identity-'));
    try {
      const file = join(dir, 'codex.exe');
      await writeFile(file, Buffer.from('fixture binary'));
      const sha256 = createHash('sha256').update('fixture binary').digest('hex');
      expect(await codexRuntimeIdentity(file, '0.171.0', 'win32-x64')).toEqual({ version: '0.171.0', platform: 'win32-x64', sha256 });
      expect(await codexRuntimeIdentity(file, undefined)).toBeUndefined();
      expect(await codexRuntimeIdentity(join(dir, 'missing.exe'), '0.171.0')).toBeUndefined();
      expect(await codexRuntimeIdentity(dir, '0.171.0')).toBeUndefined();
      // A changed binary is hashed again, not served from the cache.
      await writeFile(file, Buffer.from('a different fixture binary, longer'));
      expect((await codexRuntimeIdentity(file, '0.171.0', 'win32-x64'))?.sha256)
        .toBe(createHash('sha256').update('a different fixture binary, longer').digest('hex'));
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe('a member’s native image request', () => {
  async function tools(selection: MediaSelection | undefined, trusted = true) {
    const h = await saveHost({ trusted: () => trusted });
    const workspace = h.tools('native-member');
    const registry = new EffectiveConnectionRegistry({ registryRevision: 1, profiles: [] });
    let current = selection;
    const connections = new ImageConnectionRegistry(() => registry, () => undefined, () => current);
    const images = new ImageGenerationHost(h.assets, { connections, secret: async () => undefined, egress: async () => {}, egressCurrent: () => true });
    workspace.setImageGeneration(images);
    return { workspace, connections, h, images, select: (next: MediaSelection | undefined) => { current = next; connections.invalidateMember('native-member'); } };
  }

  it('is allowed with an epoch for a member that chose native in a trusted workspace; the epoch moves with the selection', async () => {
    const t = await tools(CODEX_NATIVE_IMAGE_BINDING);
    try {
      const first = t.workspace.nativeImageRequest();
      expect(first).toMatchObject({ state: 'allowed', epoch: expect.any(String) });
      t.select('off');
      expect(t.workspace.nativeImageRequest()).toEqual({ state: 'not-selected' });
      t.select(CODEX_NATIVE_IMAGE_BINDING);
      const again = t.workspace.nativeImageRequest();
      expect(again.state).toBe('allowed');
      expect(again).not.toEqual(first);
    } finally { t.workspace.retire(); t.images.dispose(); t.connections.dispose(); await t.h.assets.dispose(); }
  });

  it('is not allowed in an untrusted workspace or after the member’s tools are retired', async () => {
    const untrusted = await tools(CODEX_NATIVE_IMAGE_BINDING, false);
    try { expect(untrusted.workspace.nativeImageRequest()).toEqual({ state: 'not-allowed' }); }
    finally { untrusted.workspace.retire(); untrusted.images.dispose(); untrusted.connections.dispose(); await untrusted.h.assets.dispose(); }
    const retired = await tools(CODEX_NATIVE_IMAGE_BINDING);
    retired.workspace.retire();
    try { expect(retired.workspace.nativeImageRequest()).toEqual({ state: 'not-allowed' }); }
    finally { retired.images.dispose(); retired.connections.dispose(); await retired.h.assets.dispose(); }
  });
});
