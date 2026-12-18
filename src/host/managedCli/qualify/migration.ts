import { LEGACY_CODEX_MIGRATION_ENTRY, cliStoreVersionKey, LEGACY_CODEX_MIGRATION_POLICY_VERSION } from '../../../backend/cliCompatibilityPolicy';
import { canonicalJson } from '../storeLayout';
import { disabledFor, instanceContent, layoutClosureDigest, hasConsent } from './keyFacts';
import type { ManagedStartDeps } from './admission';
import { receiptForKey, receiptProblem } from './receipt';
import type { PromotedVersion } from '../contracts';

/** Offline migration only of the historical protected V1-V4 fact. Never manufactures a probe. */
export async function migrateLegacyReceipt(deps: ManagedStartDeps): Promise<void> {
  const control = deps.control.read();
  if (control.kind !== 'readable' || control.authority !== 'ok' || deps.control.readSuspension().present || deps.stillAllowed?.() === false) return;
  const record = control.snapshot.record;
  if (!record.enrolledStoreId || !record.enrollment) return;
  const open = deps.instance.open(record.enrolledStoreId);
  if (!open.ok) return;
  const ref = open.ref;
  const historical = LEGACY_CODEX_MIGRATION_ENTRY;
  const managed = historical.managed!;
  const key = cliStoreVersionKey(historical);
  if (disabledFor(record, ref.storeId, key).length) return;
  const gate = deps.instance.acquireAdmission(ref);
  if (!gate.ok) return;
  try {
    const view = deps.instance.read(ref);
    if (view.kind !== 'readable') return;
    const fact = view.snapshot.record.versions[key];
    if (!fact || fact.receipt || fact.policyEntryId !== historical.id || fact.policyVersion !== LEGACY_CODEX_MIGRATION_POLICY_VERSION ||
      fact.artifactSha256 !== managed.artifact.sha256) return;
    const digest = layoutClosureDigest(managed.layout);
    const isLive = [record.active, record.lastKnownGood].some(v => v?.storeId === ref.storeId && v.key === key);
    const probe = view.snapshot.record.probes[key];
    if (isLive && (!hasConsent(record, ref.storeId, key, digest) || probe?.closureDigest !== digest || probe.versionOutput !== historical.versionOutput)) return;
    if (probe && (probe.closureDigest !== digest || probe.versionOutput !== historical.versionOutput)) return;
    const next: PromotedVersion = { ...fact, policyEntryId: fact.version + '/win32-x64/' + fact.artifactSha256, receipt: { schema: 'unodeai.codex-release-receipt/1', storeId: ref.storeId,
      releaseTag: 'rust-v' + historical.version, asset: 'codex-package-x86_64-pc-windows-msvc.tar.gz',
      artifactSize: managed.artifact.size, layout: managed.layout, closureDigest: digest } };
    if (receiptProblem(next) || receiptForKey(deps.policy, { ...view.snapshot.record, versions: { [key]: next } }, key, deps.host).kind !== 'verified') return;
    const lease = deps.instance.createLease(ref, key, 'maintenance', deps.hostProcess);
    try {
      const checked = await deps.checkClosure(deps.instance.versionFolder(ref, key), managed.layout);
      if (!checked.ok || checked.closure.digest !== digest) return;
      await deps.instance.publish(ref, { label: 'migrate historical Codex receipt', apply: current => {
        const fresh = deps.control.read();
        if (fresh.kind !== 'readable' || fresh.authority !== 'ok' || fresh.snapshot.digest !== control.snapshot.digest ||
          deps.control.readSuspension().present || deps.stillAllowed?.() === false ||
          canonicalJson(current.versions[key]) !== canonicalJson(fact)) return { refused: 'migration authority or fact changed' };
        return { ...instanceContent(current), versions: { ...current.versions, [key]: next } };
      } });
    } finally { deps.instance.releaseLease(lease); }
  } finally { gate.handle.release(); }
}
