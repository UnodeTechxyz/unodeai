import { cliStoreVersionKey, denyCliClosure, managedInventoryProblems, CODEX_REDIRECT_HOSTS, type PolicyEntry, type ValidatedCliCompatibilityPolicy } from '../../../backend/cliCompatibilityPolicy';
import { closureDigest, closureListing } from '../../../backend/cliClosure';
import type { InstanceRecord, PromotedVersion } from '../contracts';
import { candidateId, candidateUrls, CODEX_PACKAGE_ASSET } from '../updater/currentCandidate';
import { CODEX_WINDOWS_ENTRYPOINT, codexWindowsSignerRole } from '../updater/codexWindows';

export type ReceiptEntry = Pick<PolicyEntry, 'id' | 'version' | 'versionOutput' | 'os' | 'arch' | 'provider'> & { managed: NonNullable<PolicyEntry['managed']> };

export function receiptEntry(fact: PromotedVersion): ReceiptEntry | undefined {
  const r = fact.receipt;
  if (!r) return;
  return {
    id: fact.policyEntryId, provider: fact.provider, version: fact.version, versionOutput: 'codex-cli ' + fact.version,
    os: fact.os, arch: fact.arch,
    managed: { artifact: { kind: 'tar.gz', name: r.asset, size: r.artifactSize, sha256: fact.artifactSha256,
      urls: candidateUrls(fact.version), redirectHosts: [...CODEX_REDIRECT_HOSTS] }, layout: r.layout },
  };
}

/** Only protected promotion facts are accepted; metadata alone cannot establish a receipt. */
export function receiptProblem(fact: PromotedVersion): string | undefined {
  try {
    const r = fact.receipt;
    if (!r || r.schema !== 'unodeai.codex-release-receipt/1' || typeof r.storeId !== 'string' || !/^[0-9a-f]{32}$/.test(r.storeId) ||
      Object.keys(r).some(k => !['schema', 'storeId', 'releaseTag', 'asset', 'artifactSize', 'layout', 'closureDigest'].includes(k)) ||
      r.releaseTag !== 'rust-v' + fact.version || r.asset !== CODEX_PACKAGE_ASSET ||
      fact.provider !== 'codex-cli' || fact.os !== 'win32' || fact.arch !== 'x64') return 'invalid receipt identity';
    const entry = receiptEntry(fact)!;
    if (cliStoreVersionKey(entry) !== fact.key || managedInventoryProblems(fact.version, entry.managed).length) return 'invalid receipt inventory';
    const layout = r.layout;
    const currentId = candidateId({ version: fact.version, os: fact.os, arch: fact.arch, asset: r.asset, size: r.artifactSize, sha256: fact.artifactSha256 });
    if (fact.policyEntryId !== currentId) return 'receipt artifact identity mismatch';
    if (layout.entrypoint !== CODEX_WINDOWS_ENTRYPOINT || !layout.files.some(f => f.path === layout.entrypoint && f.pe && f.signer === 'openai') ||
      !layout.files.some(f => f.path === 'codex-package.json') || !layout.dirs.includes('codex-resources') || !layout.dirs.includes('codex-path') ||
      layout.ignoredEntries.length || layout.files.reduce((total, f) => total + f.size, 0) !== layout.unpackedBytes || layout.files.some(f => codexWindowsSignerRole(f.path, f.pe) !== f.signer) ||
      closureDigest(closureListing(layout.files)) !== r.closureDigest) return 'invalid receipt closure or signer roles';
    const v = fact.verification;
    if (v.files !== layout.files.length || v.bytes !== layout.unpackedBytes ||
      v.signed.openai !== layout.files.filter(f => f.signer === 'openai').length ||
      v.signed.microsoftCrt !== layout.files.filter(f => f.signer === 'microsoft-crt').length ||
      JSON.stringify([...v.unsigned].sort()) !== JSON.stringify(layout.files.filter(f => f.signer === 'unsigned').map(f => f.path).sort())) return 'receipt verification does not match inventory';
    return;
  } catch { return 'malformed release receipt'; }
}

export function receiptForKey(policy: ValidatedCliCompatibilityPolicy, instance: InstanceRecord, key: string, host: { os: string; arch: string }) {
  const fact = instance.versions[key];
  if (!fact || fact.key !== key || fact.receipt?.storeId !== instance.storeId || fact.os !== host.os || fact.arch !== host.arch ||
    receiptProblem(fact)) return { kind: 'none' as const, detail: 'No valid verified release receipt for this version.' };
  const entry = receiptEntry(fact)!;
  const layout = entry.managed.layout;
  const keyDeny = policy.entries.find(entry => entry.provider === 'codex-cli' && entry.status !== 'qualified' && entry.managed?.artifact.sha256 === fact.artifactSha256 && cliStoreVersionKey(entry) === key);
  if (keyDeny) return { kind: 'bad' as const, reason: keyDeny.statusReason ?? keyDeny.status, entry };
  const deny = denyCliClosure(policy, { provider: 'codex-cli', kind: 'package', executablePath: layout.entrypoint, files: layout.files }, host);
  if (deny) return { kind: 'bad' as const, reason: deny.reason, entry };
  return { kind: 'verified' as const, entry, layout, closureDigest: fact.receipt!.closureDigest };
}
