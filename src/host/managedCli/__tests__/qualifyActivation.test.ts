import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { LEGACY_CODEX_MIGRATION_ENTRY, LEGACY_CODEX_MIGRATION_POLICY_VERSION } from '../../../backend/cliCompatibilityPolicy';
import { activateVersion, qualifyVersion } from '../qualify/qualification';
import { migrateLegacyReceipt } from '../qualify/migration';
import { launchableKey } from '../qualify/policyReconcile';
import { managedCodexCard } from '../qualify/cardState';
import { receiptForKey } from '../qualify/receipt';
import { codexEntry, digestOf, enrolledWorld, harness, HOST, keyOf, seedVersion, testPolicy, verifiedFacts } from './qualifyFixtures';

const ENTRY = codexEntry({ version: '0.221.0' });
const KEY = keyOf(ENTRY);
const policy = testPolicy([]);
const setup = () => {
  const enrolled = enrolledWorld({ autoMode: true });
  seedVersion(enrolled, ENTRY);
  return { ...enrolled, ...harness(enrolled.world, policy) };
};

describe('CLIQ-M3: standing authority over verified receipts', () => {
  it('no membership, no per-version consent, no activation until matched pass', async () => {
    const { world, ref, deps, probe } = setup();
    expect(world.controlRecord().activationConsents).toEqual([]);
    expect(await activateVersion(deps, ref, KEY)).toMatchObject({ activated: false });
    const state = managedCodexCard({ suspension: deps.control.readSuspension(), control: deps.control.read(), instance: deps.instance.read(ref), policy, host: HOST, formatTime: x => x });
    expect(state.actions.map(a => a.id)).not.toContain('review');
    expect(await qualifyVersion(deps, ref, KEY, 'qualification')).toMatchObject({ outcome: 'ready', activation: { activated: true } });
    expect(probe.calls).toHaveLength(1);
    expect(world.controlRecord().activationConsents).toEqual([]);
    expect(launchableKey({ suspension: deps.control.readSuspension(), control: deps.control.read(), instance: deps.instance.read(ref), policy, host: HOST })).toMatchObject({ launchable: true, role: 'active', versionName: ENTRY.version });
  });

  it('a second unseen release activates, previous active becomes offline LKG', async () => {
    const { world, ref, deps } = setup();
    await qualifyVersion(deps, ref, KEY, 'qualification');
    const newer = codexEntry({ version: '0.222.0' });
    seedVersion({ world, ref }, newer);
    await qualifyVersion(deps, ref, keyOf(newer), 'qualification');
    expect(world.controlRecord()).toMatchObject({ active: { key: keyOf(newer) }, lastKnownGood: { key: KEY } });
    world.writeControl('reduction', content => ({ ...content, disabled: [{ storeId: ref.storeId, key: keyOf(newer), reason: 'local-bad', at: world.now() }] }));
    expect(launchableKey({ suspension: deps.control.readSuspension(), control: deps.control.read(), instance: deps.instance.read(ref), policy, host: HOST })).toMatchObject({ launchable: true, role: 'last-known-good', versionName: ENTRY.version });
  });

  it('refuses disabled, floor-behind and changed bytes without a new probe', async () => {
    const disabled = setup();
    disabled.world.writeControl('reduction', c => ({ ...c, disabled: [{ storeId: disabled.ref.storeId, key: KEY, reason: 'consent-withdrawn', at: disabled.world.now() }] }));
    expect(await qualifyVersion(disabled.deps, disabled.ref, KEY, 'qualification')).toMatchObject({ outcome: 'refused', reason: 'disabled' });
    const floor = setup();
    floor.world.writeControl('reduction', c => c);
    floor.world.loseNewestControlGeneration();
    expect(await qualifyVersion(floor.deps, floor.ref, KEY, 'qualification')).toMatchObject({ outcome: 'refused', reason: 'control' });
    const changed = setup();
    changed.world.folderDigests.set(changed.deps.instance.versionFolder(changed.ref, KEY), 'e'.repeat(64));
    expect(await qualifyVersion(changed.deps, changed.ref, KEY, 'qualification')).toMatchObject({ outcome: 'refused', reason: 'closure-changed' });
    expect(changed.probe.calls).toHaveLength(0);
  });

  it('stale authority after idle pass cannot activate', async () => {
    const { world, ref } = setup();
    const { deps } = harness(world, policy, { probeSteps: [{ during: () => { world.writeControl('reduction', c => ({ ...c, scheduler: { autoMode: false, epoch: c.scheduler.epoch + 1 } })); } }] });
    expect(await qualifyVersion(deps, ref, KEY, 'qualification')).toMatchObject({ outcome: 'not-recorded' });
    expect(world.controlRecord().active).toBeNull();
  });

  it('legacy unprobed promotion migrates idempotently, never fabricates ProbePass', async () => {
    const old = LEGACY_CODEX_MIGRATION_ENTRY;
    const { world, ref } = enrolledWorld();
    seedVersion({ world, ref }, old);
    const fact = verifiedFacts(old, ref.storeId);
    const { receipt: _receipt, ...legacy } = fact;
    world.writeInstance(ref, c => ({ ...c, versions: { [keyOf(old)]: { ...legacy, policyEntryId: old.id, policyVersion: LEGACY_CODEX_MIGRATION_POLICY_VERSION } } }));
    const { deps, probe } = harness(world, policy);
    await migrateLegacyReceipt(deps);
    expect(world.instanceRecord(ref).versions[keyOf(old)].receipt?.closureDigest).toBe(digestOf(old));
    expect(world.instanceRecord(ref).probes).toEqual({});
    const before = world.instanceRecord(ref);
    await migrateLegacyReceipt(deps);
    expect(world.instanceRecord(ref)).toEqual(before);
    expect(probe.calls).toHaveLength(0);
  });

  it('legacy active retains its exact previous pass and receipt launches without discovery', async () => {
    const old = LEGACY_CODEX_MIGRATION_ENTRY;
    const { world, ref } = enrolledWorld();
    const key = keyOf(old);
    seedVersion({ world, ref }, old, { active: true, consent: true, probe: true });
    const { receipt: _receipt, ...legacy } = verifiedFacts(old, ref.storeId);
    world.writeInstance(ref, c => ({ ...c, versions: { [key]: { ...legacy, policyEntryId: old.id, policyVersion: LEGACY_CODEX_MIGRATION_POLICY_VERSION } } }));
    const { deps } = harness(world, policy);
    const pass = world.instanceRecord(ref).probes[key];
    await migrateLegacyReceipt(deps);
    expect(world.instanceRecord(ref).probes[key]).toEqual(pass);
    expect(receiptForKey(policy, world.instanceRecord(ref), key, HOST).kind).toBe('verified');
    expect(launchableKey({ suspension: deps.control.readSuspension(), control: deps.control.read(), instance: deps.instance.read(ref), policy, host: HOST })).toMatchObject({ launchable: true });
  });

  it('legacy migration refuses missing live probe, disabled state and changed files without replacing facts', async () => {
    const old = LEGACY_CODEX_MIGRATION_ENTRY;
    const key = keyOf(old);
    for (const which of ['missing-pass', 'missing-consent', 'wrong-artifact', 'disabled', 'changed'] as const) {
      const { world, ref } = enrolledWorld();
      seedVersion({ world, ref }, old, { active: true, consent: which !== 'missing-consent', probe: which !== 'missing-pass',
        ...(which === 'disabled' ? { disabled: [{ reason: 'consent-withdrawn' as const }] } : {}) });
      const { receipt: _receipt, ...legacy } = verifiedFacts(old, ref.storeId);
      world.writeInstance(ref, c => ({ ...c, versions: { [key]: { ...legacy, policyEntryId: old.id, policyVersion: LEGACY_CODEX_MIGRATION_POLICY_VERSION } } }));
      if (which === 'wrong-artifact') world.writeInstance(ref, c => ({ ...c, versions: { [key]: { ...c.versions[key], artifactSha256: c.versions[key].artifactSha256.slice(0, 16) + 'f'.repeat(48) } } }));
      const { deps, probe } = harness(world, policy);
      if (which === 'changed') world.folderDigests.set(deps.instance.versionFolder(ref, key), 'f'.repeat(64));
      const before = world.instanceRecord(ref);
      await migrateLegacyReceipt(deps);
      expect(world.instanceRecord(ref), which).toEqual(before);
      expect(probe.calls).toHaveLength(0);
    }
  });

  it('receipt identity, store and schema mismatches cannot become launch facts', () => {
    const { world, ref, deps } = setup();
    const original = world.instanceRecord(ref).versions[KEY];
    for (const fact of [
      { ...original, artifactSha256: 'f'.repeat(64) },
      { ...original, receipt: { ...original.receipt!, storeId: 'f'.repeat(32) } },
      { ...original, receipt: { ...original.receipt!, schema: 'unknown/2' } },
      { ...original, receipt: { ...original.receipt!, closureDigest: 'f'.repeat(64) } },
    ]) {
      expect(receiptForKey(policy, { ...world.instanceRecord(ref), versions: { [KEY]: fact } } as never, KEY, deps.host).kind).toBe('none');
    }
  });

  it('does not retain a previous active version whose bytes no longer match', async () => {
    const { world, ref, deps } = setup();
    await qualifyVersion(deps, ref, KEY, 'qualification');
    world.folderDigests.set(deps.instance.versionFolder(ref, KEY), 'f'.repeat(64));
    const newer = codexEntry({ version: '0.222.0' });
    seedVersion({ world, ref }, newer);
    expect(await qualifyVersion(deps, ref, keyOf(newer), 'qualification')).toMatchObject({ outcome: 'ready', activation: { activated: true } });
    expect(world.controlRecord()).toMatchObject({ active: { key: keyOf(newer) }, lastKnownGood: null });
  });

  it('refuses an earlier promotion of the same version', async () => {
    const { world, ref, deps } = setup();
    await qualifyVersion(deps, ref, KEY, 'qualification');
    const older = codexEntry({ version: ENTRY.version });
    older.managed!.artifact.sha256 = 'e'.repeat(64);
    const olderKey = keyOf(older);
    seedVersion({ world, ref }, older, { probe: true });
    world.writeInstance(ref, c => ({ ...c, versions: { ...c.versions, [olderKey]: { ...c.versions[olderKey], promotedAt: '2026-10-20T00:00:00.000Z' } } }));
    expect(await activateVersion(deps, ref, olderKey)).toMatchObject({ activated: false, reason: 'an equally recent version is already active' });
    expect(world.controlRecord().active?.key).toBe(KEY);
  });

  it('rejects receipt signer-role and verification-count inconsistencies', () => {
    const { world, ref } = setup();
    const wrongRole = codexEntry({ version: ENTRY.version });
    wrongRole.managed!.layout.files.find(f => f.path === 'bin/codex-command-runner.exe')!.signer = 'unsigned';
    const original = verifiedFacts(ENTRY, ref.storeId);
    const invalid = [verifiedFacts(wrongRole, ref.storeId),
      { ...original, verification: { ...original.verification, files: original.verification.files + 1 } },
      { ...original, verification: { ...original.verification, bytes: original.verification.bytes + 1 } },
      { ...original, verification: { ...original.verification, signed: { ...original.verification.signed, openai: original.verification.signed.openai + 1 } } },
      { ...original, verification: { ...original.verification, signed: { ...original.verification.signed, microsoftCrt: original.verification.signed.microsoftCrt + 1 } } },
      { ...original, verification: { ...original.verification, unsigned: [] } }];
    for (const fact of invalid) {
      expect(receiptForKey(policy, { ...world.instanceRecord(ref), versions: { [KEY]: fact } }, KEY, HOST).kind).toBe('none');
    }
  });

  it('honors a denied artifact key even when the policy layout differs', () => {
    const { world, ref } = setup();
    const denied = codexEntry({ version: ENTRY.version, status: 'bad', layoutSalt: 'other layout' });
    expect(receiptForKey(testPolicy([denied]), world.instanceRecord(ref), KEY, HOST)).toMatchObject({ kind: 'bad' });
  });

  it('runtime cutover and discovery card, not notices', () => {
    const host = readFileSync('src/host/cliRuntimeHost.ts', 'utf8');
    const extension = readFileSync('src/extension.ts', 'utf8');
    expect(host).toContain('new CurrentReleaseUpdater(');
    expect(host).not.toContain('new ManagedCodexUpdater(');
    expect(extension).not.toContain('offerManagedCodexReview');
    expect(extension).toContain("onManagedDiscoveryFailure: detail => managedCodexPanel()?.setTask");
  });
});
