import { visit } from 'jsonc-parser';
import { CLI_LATEST_HOST, CLI_LATEST_LIMITS, cliLatestVersionUrl, parseNpmLatestVersion, compareCliVersions } from '../../../backend/cliRuntime';
import { CLI_POLICY_LIMITS, CODEX_ARTIFACT_HOSTS, CODEX_REDIRECT_HOSTS, cliStoreVersionKey } from '../../../backend/cliCompatibilityPolicy';
import { refusedDownloadUrl, type DownloadFetch } from '../../cliDelivery/boundedDownload';
import type { ControlRecord, InstanceView } from '../contracts';
import { keyDisabled, meetsCodexVersionFloor, versionOfKey } from './installable';

export const CODEX_PACKAGE_ASSET = 'codex-package-x86_64-pc-windows-msvc.tar.gz';
export const CODEX_RELEASE_API_HOST = 'api.github.com';
export const CODEX_RELEASE_HOSTS = Object.freeze([CLI_LATEST_HOST, CODEX_RELEASE_API_HOST, ...CODEX_ARTIFACT_HOSTS, ...CODEX_REDIRECT_HOSTS]);

export interface ManagedCandidate {
  readonly version: string;
  readonly os: 'win32';
  readonly arch: 'x64';
  readonly asset: typeof CODEX_PACKAGE_ASSET;
  readonly size: number;
  readonly sha256: string;
}

export function candidateId(candidate: ManagedCandidate): string {
  return candidate.version + '/win32-x64/' + candidate.sha256;
}

export function candidateKey(candidate: ManagedCandidate): string {
  return cliStoreVersionKey({ ...candidate, managed: { artifact: { sha256: candidate.sha256 } } });
}

export function candidateUrls(version: string): string[] {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) || !meetsCodexVersionFloor(version)) throw new Error('Unsupported stable Codex version');
  return [
    'https://releases.openai.com/codex/releases/' + version + '/' + CODEX_PACKAGE_ASSET,
    'https://github.com/openai/codex/releases/download/rust-v' + version + '/' + CODEX_PACKAGE_ASSET,
  ];
}

export function missingCandidateHosts(consented: readonly string[]): string[] {
  return CODEX_RELEASE_HOSTS.filter(host => !consented.includes(host));
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Malformed release metadata');
  return value as Record<string, unknown>;
}

/** Reject ambiguous JSON and unreasonable nesting before interpreting any official metadata. */
export function boundedCandidateJson(body: string, limit: number): unknown {
  if (Buffer.byteLength(body) > limit) throw new Error('Oversized release metadata');
  const stack: Array<Set<string> | undefined> = [];
  const begin = (keys: Set<string> | undefined): void => {
    if (stack.length >= 64) throw new Error('Metadata nesting exceeds bound');
    stack.push(keys);
  };
  visit(body, {
    onObjectBegin: () => begin(new Set()),
    onArrayBegin: () => begin(undefined),
    onObjectEnd: () => { stack.pop(); },
    onArrayEnd: () => { stack.pop(); },
    onObjectProperty: key => {
      const keys = stack[stack.length - 1];
      if (!keys || keys.has(key)) throw new Error('Duplicate metadata field');
      keys.add(key);
    },
    onError: () => { throw new Error('Malformed metadata JSON'); },
  }, { disallowComments: true, allowTrailingComma: false });
  return JSON.parse(body);
}

/** The GitHub release is selected by the npm stable number, not by a URL in a response. */
export function parseReleaseCandidate(version: string, releaseBody: string, sums: string): ManagedCandidate {
  const urls = candidateUrls(version);
  const release = record(boundedCandidateJson(releaseBody, CLI_LATEST_LIMITS.bytes));
  if (release.tag_name !== 'rust-v' + version || release.draft !== false || release.prerelease !== false || !Array.isArray(release.assets) || release.assets.length > 1000) {
    throw new Error('Release does not match stable Codex version');
  }
  const assets = release.assets.map(record).filter(asset => asset.name === CODEX_PACKAGE_ASSET);
  if (assets.length !== 1) throw new Error('Expected exactly one Windows x64 asset');
  const asset = assets[0];
  if (asset.browser_download_url !== urls[1] || typeof asset.size !== 'number' || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > CLI_POLICY_LIMITS.maxArtifactBytes) {
    throw new Error('Invalid release asset URL or size');
  }
  if (Buffer.byteLength(sums) > 64 * 1024) throw new Error('Oversized checksum metadata');
  const digests = new Map<string, string>();
  for (const line of sums.trimEnd().split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64}) [ *]([A-Za-z0-9._-]+)$/.exec(line);
    if (!match || digests.has(match[2])) throw new Error('Malformed or duplicate checksum row');
    digests.set(match[2], match[1].toLowerCase());
  }
  const sha256 = digests.get(CODEX_PACKAGE_ASSET);
  if (!sha256 || (asset.digest !== undefined && asset.digest !== 'sha256:' + sha256)) throw new Error('Official checksums disagree or are missing');
  return Object.freeze({ version, os: 'win32', arch: 'x64', asset: CODEX_PACKAGE_ASSET, size: asset.size, sha256 });
}

export class MetadataTransientError extends Error {}

export interface CandidateDiscoveryDeps {
  fetch: DownloadFetch;
  signal: AbortSignal;
  /** Read live enrollment/host authority immediately before requests and after reads. */
  allowed: (host: string) => boolean;
}

/** Bounded metadata only. Never follow a metadata redirect or send credentials. */
async function metadata(url: string, limit: number, deps: CandidateDiscoveryDeps): Promise<string> {
  const parsed = new URL(url);
  const host = parsed.hostname;
  if (refusedDownloadUrl(parsed, new Set(CODEX_RELEASE_HOSTS)) || !deps.allowed(host) || deps.signal.aborted) throw new Error('Metadata host not allowed: ' + host);
  const controller = new AbortController();
  let stop!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => { controller.abort(); reject(new MetadataTransientError('Metadata request stopped')); };
  });
  const timeout = setTimeout(stop, CLI_LATEST_LIMITS.timeoutMs);
  deps.signal.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([cancelled, (async () => {
      const response = await deps.fetch(url, { method: 'GET', redirect: 'manual', credentials: 'omit', headers: { accept: 'application/json, text/plain' }, signal: controller.signal }).catch(() => { throw new MetadataTransientError('Metadata unavailable: ' + host); });
      if (response.status !== 200 || response.redirected || !response.body || (response.url && response.url !== url)) {
        void response.body?.cancel().catch(() => undefined);
        throw new MetadataTransientError('Metadata unavailable: ' + host);
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        for (;;) {
          const next = await reader.read().catch(() => { throw new MetadataTransientError('Metadata stream interrupted'); });
          if (controller.signal.aborted || !deps.allowed(host)) throw new Error('Metadata authority changed');
          if (next.done) break;
          bytes += next.value.byteLength;
          if (bytes > limit) throw new Error('Oversized metadata');
          chunks.push(next.value);
        }
        return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
      } finally {
        void reader.cancel().catch(() => undefined);
      }
    })()]);
  } finally {
    clearTimeout(timeout);
    deps.signal.removeEventListener('abort', stop);
    controller.abort();
  }
}

/** M3 connects this to standing enrollment, not to the old qualified-entry admission. */
export async function discoverManagedCandidate(deps: CandidateDiscoveryDeps): Promise<ManagedCandidate> {
  const npm = await metadata(cliLatestVersionUrl('codex-cli'), CLI_LATEST_LIMITS.bytes, deps);
  boundedCandidateJson(npm, CLI_LATEST_LIMITS.bytes);
  const version = parseNpmLatestVersion('codex-cli', npm);
  if (!meetsCodexVersionFloor(version)) throw new Error('Unsupported stable Codex version');
  const release = await metadata('https://api.github.com/repos/openai/codex/releases/tags/rust-v' + version, CLI_LATEST_LIMITS.bytes, deps);
  const sums = await metadata('https://releases.openai.com/codex/releases/' + version + '/codex-package_SHA256SUMS', 64 * 1024, deps);
  return parseReleaseCandidate(version, release, sums);
}

/** Current candidate only; no downgrade or replacing an existing digest-prefix collision. */
export function candidateEligibility(candidate: ManagedCandidate, control: ControlRecord, instance: InstanceView, repair = false): 'eligible' | 'not-enrolled' | 'instance-unusable' | 'older' | 'already-promoted' | 'collision' | 'disabled' | 'needs-host-consent' {
  const store = control.enrolledStoreId;
  if (!store || !control.enrollment) return 'not-enrolled';
  if (instance.kind !== 'readable' || instance.snapshot.record.storeId !== store) return 'instance-unusable';
  if (missingCandidateHosts(control.enrollment.consentedHosts).length) return 'needs-host-consent';
  const key = candidateKey(candidate);
  const versions = instance.snapshot.record.versions;
  const active = control.active?.storeId === store ? control.active.key : undefined;
  if (active && !repair) {
    const version = versions[active]?.version ?? versionOfKey(active);
    if (!version || (compareCliVersions(candidate.version, version) ?? -1) < 0) return 'older';
  }
  if (!repair && keyDisabled(control, store, key)) return 'disabled';
  const fact = versions[key];
  if (fact) return fact.artifactSha256 === candidate.sha256 ? 'already-promoted' : 'collision';
  if (active === key && !repair) return 'collision';
  return 'eligible';
}
