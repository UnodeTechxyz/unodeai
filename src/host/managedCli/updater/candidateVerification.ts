import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { CLI_POLICY_LIMITS, CLI_STORE_PATH_LAYOUT, CODEX_REDIRECT_HOSTS, denyCliClosure, type PolicyLayout, type ValidatedCliCompatibilityPolicy } from '../../../backend/cliCompatibilityPolicy';
import { CLI_CLOSURE_LIMITS, closureDigest, closureListing } from '../../../backend/cliClosure';
import { boundedDownload, type DownloadFetch } from '../../cliDelivery/boundedDownload';
import { extractTarGz, type TarLayout } from '../../cliDelivery/tarReader';
import { checkAuthenticodeSignatures, type AuthenticodeCheckDeps, type AuthenticodeCheckRequest, type AuthenticodeCheckResult } from '../../windowsAuthenticode';
import type { PromotedVersion, ReleaseReceipt, StagingFolder, ScheduleFailureClass } from '../contracts';
import { CODEX_WINDOWS_ENTRYPOINT, codexWindowsSignerRole } from './codexWindows';
import { boundedCandidateJson, candidateId, candidateKey, candidateUrls, missingCandidateHosts, CODEX_PACKAGE_ASSET, type ManagedCandidate } from './currentCandidate';

/** V1?V4 evidence published atomically with the protected promotion. */
export interface VerifiedCandidateReceipt extends PromotedVersion {
  receipt: ReleaseReceipt;
}

export class CandidateVerificationError extends Error {
  constructor(readonly failure: ScheduleFailureClass, message: string) { super(message); }
}

export interface CandidateVerificationDeps {
  fetch: DownloadFetch;
  signal: AbortSignal;
  /** Must check live store, enrollment, scheduler, window and write-root authority as in the legacy task. */
  stillAllowed: () => boolean;
  consentedHosts: () => readonly string[];
  authenticode: AuthenticodeCheckDeps;
  workspaceRoots?: readonly string[];
  worktreeRoots?: readonly string[];
  checkSignatures?: (request: AuthenticodeCheckRequest, deps: AuthenticodeCheckDeps) => Promise<AuthenticodeCheckResult>;
  now: () => number;
  onPhase?: (phase: 'V2' | 'V3' | 'V4') => void;
  onProgress?: (receivedBytes: number, size: number) => void;
  ensureUnpackedCapacity: (bytes: number) => Promise<void>;
}

function checkActive(deps: CandidateVerificationDeps): void {
  if (deps.signal.aborted || !deps.stillAllowed() || missingCandidateHosts(deps.consentedHosts()).length) throw new Error('Candidate authority changed or host not consented');
}

function maxPath(candidate: ManagedCandidate): number {
  const store = CLI_STORE_PATH_LAYOUT;
  const instance = store.profileChars + store.storeBelowProfile.length + store.storeIdChars;
  return CLI_POLICY_LIMITS.maxStorePathChars - Math.max(instance + store.versionsSegment.length + candidateKey(candidate).length + 1,
    instance + store.stagingSegment.length + store.stagingTokenChars + store.payloadSegment.length);
}

/** Exact supported descriptor, including version, target and fixed companion directories. */
function validateDescriptor(data: Buffer, candidate: ManagedCandidate, dirs: Set<string>): void {
  if (data.length > CLI_CLOSURE_LIMITS.maxPackageMetadataBytes) throw new Error('Oversized package descriptor');
  const metadata = boundedCandidateJson(new TextDecoder('utf-8', { fatal: true }).decode(data), CLI_CLOSURE_LIMITS.maxPackageMetadataBytes);
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('Unsupported package descriptor');
  const descriptor = metadata as Record<string, unknown>;
  if (descriptor.layoutVersion !== 1 || descriptor.version !== candidate.version || descriptor.target !== 'x86_64-pc-windows-msvc'
    || descriptor.variant !== 'codex' || descriptor.entrypoint !== CODEX_WINDOWS_ENTRYPOINT || descriptor.resourcesDir !== 'codex-resources'
    || descriptor.pathDir !== 'codex-path' || !dirs.has(descriptor.resourcesDir) || !dirs.has(descriptor.pathDir)) throw new Error('Unsupported package descriptor');
}

/** Re-read the actual extraction against the archive inventory, including empty directories and exact names. */
async function inspectPayload(payload: string, inventory: TarLayout, candidate: ManagedCandidate, deps: CandidateVerificationDeps): Promise<PolicyLayout> {
  const files = new Map(inventory.files.map(file => [file.path, file]));
  const dirs = new Set(inventory.dirs);
  const seen = new Set<string>();
  const rows: PolicyLayout['files'] = [];
  async function walk(relative: string): Promise<void> {
    checkActive(deps);
    const folder = path.join(payload, ...relative.split('/'));
    const rootStat = await fs.lstat(folder);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('Invalid payload folder');
    for (const name of await fs.readdir(folder)) {
      checkActive(deps);
      const rel = relative ? relative + '/' + name : name;
      const absolute = path.join(folder, name);
      const stat = await fs.lstat(absolute);
      if (stat.isSymbolicLink() || seen.has(rel)) throw new Error('Unexpected payload link or duplicate');
      seen.add(rel);
      if (stat.isDirectory() && dirs.has(rel)) { await walk(rel); continue; }
      const row = files.get(rel);
      if (!stat.isFile() || !row || stat.size !== row.size) throw new Error('Unexpected payload entry or size');
      const handle = await fs.open(absolute, 'r');
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(64 * 1024);
      let offset = 0;
      let pe = false;
      let firstByte: number | undefined;
      const descriptor = rel === 'codex-package.json' ? Buffer.alloc(Math.min(row.size, CLI_CLOSURE_LIMITS.maxPackageMetadataBytes + 1)) : undefined;
      try {
        while (offset < row.size) {
          if (deps.signal.aborted) throw new Error('Verification stopped');
          const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, row.size - offset), offset);
          if (!bytesRead) throw new Error('Truncated payload');
          if (offset === 0) { firstByte = buffer[0]; pe = bytesRead >= 2 && firstByte === 0x4d && buffer[1] === 0x5a; }
          else if (offset === 1) pe = firstByte === 0x4d && buffer[0] === 0x5a;
          hash.update(buffer.subarray(0, bytesRead));
          if (descriptor && offset < descriptor.length) buffer.copy(descriptor, offset, 0, Math.min(bytesRead, descriptor.length - offset));
          offset += bytesRead;
        }
        if ((await handle.stat()).size !== row.size || hash.digest('hex') !== row.sha256) throw new Error('Payload digest mismatch');
      } finally { await handle.close(); }
      if (descriptor) validateDescriptor(descriptor, candidate, dirs);
      const signer = codexWindowsSignerRole(rel, pe);
      rows.push({ ...row, pe, signer });
    }
  }
  await walk('');
  if (seen.size !== files.size + dirs.size || !files.has(CODEX_WINDOWS_ENTRYPOINT) || !files.has('codex-package.json')) throw new Error('Missing package entries');
  return { entrypoint: inventory.entrypoint, unpackedBytes: inventory.unpackedBytes, dirs: [...dirs], files: rows, ignoredEntries: [] };
}

/** Inert verification in caller-owned staging. The existing download-task lease/intent/cap/deadline/promotion
 * lifecycle calls this for current candidates; M3 supplies durable receipt publication at cutover. */
export async function verifyManagedCandidate(candidate: ManagedCandidate, staging: StagingFolder, policy: ValidatedCliCompatibilityPolicy, deps: CandidateVerificationDeps): Promise<VerifiedCandidateReceipt> {
  checkActive(deps);
  const urls = candidateUrls(candidate.version);
  if (candidate.os !== 'win32' || candidate.arch !== 'x64' || candidate.asset !== CODEX_PACKAGE_ASSET) throw new Error('Unsupported candidate platform');
  const downloaded = await boundedDownload({
    urls, redirectHosts: CODEX_REDIRECT_HOSTS, size: candidate.size, sha256: candidate.sha256,
    targetPath: staging.artifact, signal: deps.signal, onProgress: deps.onProgress,
    shouldContinue: () => !deps.signal.aborted && deps.stillAllowed() && !missingCandidateHosts(deps.consentedHosts()).length,
  }, { fetch: deps.fetch });
  if (!downloaded.ok) throw new CandidateVerificationError(downloaded.failure === 'timeout' ? 'timeout' : downloaded.failure === 'network' || downloaded.failure === 'http' || downloaded.failure === 'cancelled' ? 'network' : downloaded.failure === 'refused-url' ? 'host-not-allowed' : downloaded.failure === 'file' ? 'file' : 'integrity', 'V1: ' + downloaded.reason);
  deps.onPhase?.('V2');
  checkActive(deps);
  const scanned = await extractTarGz({
    archivePath: staging.artifact, payloadDir: staging.payload, signal: deps.signal, inventoryOnly: true,
    maxRelativePathChars: maxPath(candidate), layout: { entrypoint: CODEX_WINDOWS_ENTRYPOINT, unpackedBytes: 0, files: [], dirs: [], ignoredEntries: [] },
  });
  if (!scanned.ok) throw new CandidateVerificationError(scanned.failure === 'file' ? 'file' : 'integrity', 'V2: ' + scanned.detail);
  if (!scanned.inventory) throw new Error('V2: archive inventory refused');
  await deps.ensureUnpackedCapacity(scanned.inventory.unpackedBytes);
  checkActive(deps);
  const extracted = await extractTarGz({ archivePath: staging.artifact, payloadDir: staging.payload, signal: deps.signal, layout: scanned.inventory });
  if (!extracted.ok) throw new CandidateVerificationError(extracted.failure === 'file' ? 'file' : 'integrity', 'V2: ' + extracted.detail);
  deps.onPhase?.('V3');
  const layout = await inspectPayload(staging.payload, scanned.inventory, candidate, deps);
  if (denyCliClosure(policy, { provider: 'codex-cli', kind: 'package', executablePath: layout.entrypoint, files: layout.files }, candidate)) throw new Error('Denied managed package');
  checkActive(deps);
  deps.onPhase?.('V4');
  const signedFiles = layout.files.filter(file => file.pe).map(file => ({
    path: path.join(staging.payload, ...file.path.split('/')), signer: file.signer, pinnedDigestVerified: true,
  }));
  let verdict: AuthenticodeCheckResult;
  try { verdict = await (deps.checkSignatures ?? checkAuthenticodeSignatures)({
    files: signedFiles, signers: policy.signers, ownedFolder: staging.root, ownedTmp: staging.root,
    workspaceRoots: deps.workspaceRoots ?? [], worktreeRoots: deps.worktreeRoots ?? [],
  }, deps.authenticode); } catch { throw new CandidateVerificationError('signature-unavailable', 'V4: signature check unavailable'); }
  checkActive(deps);
  if (verdict.status !== 'checked') throw new CandidateVerificationError('signature-unavailable', 'V4: signature check unavailable');
  if (!verdict.accepted || verdict.revoked || verdict.files.length !== signedFiles.length
    || verdict.files.some((file, index) => !file.accepted || file.path !== signedFiles[index].path || file.signer !== signedFiles[index].signer)) throw new CandidateVerificationError('signature', 'V4: signature role refused');
  // Confirm the signature reader did not leave unexpected or changed payload bytes.
  await inspectPayload(staging.payload, scanned.inventory, candidate, deps);
  checkActive(deps);
  const unsigned = layout.files.filter(file => file.signer === 'unsigned').map(file => file.path);
  return {
    key: candidateKey(candidate), provider: 'codex-cli', version: candidate.version, os: 'win32', arch: 'x64',
    policyVersion: policy.policyVersion, policyEntryId: candidateId(candidate), artifactSha256: candidate.sha256,
    taskToken: staging.taskToken, promotedAt: new Date(deps.now()).toISOString(),
    verification: {
      files: layout.files.length, bytes: layout.unpackedBytes,
      signed: { openai: layout.files.filter(file => file.signer === 'openai').length, microsoftCrt: layout.files.filter(file => file.signer === 'microsoft-crt').length },
      unsigned, revocation: verdict.revocation === 'confirmed-online' ? 'confirmed-online' : 'not-confirmed-offline',
    },
    receipt: { schema: 'unodeai.codex-release-receipt/1', storeId: staging.storeId, releaseTag: 'rust-v' + candidate.version, asset: candidate.asset,
      artifactSize: candidate.size, layout, closureDigest: closureDigest(closureListing(layout.files)) },
  };
}
