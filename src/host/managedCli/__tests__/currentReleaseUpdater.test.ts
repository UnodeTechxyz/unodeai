import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostShutdown } from '../../../backend/processTree';
import { CLI_POLICY_LIMITS } from '../../../backend/cliCompatibilityPolicy';
import { closureDigest, closureListing } from '../../../backend/cliClosure';
import { cliLatestVersionUrl } from '../../../backend/cliRuntime';
import type { DownloadTaskResult } from '../updater/downloadTask';
import { qualifyVersion } from '../qualify/qualification';
import { newStoreToken } from '../storeLayout';
import { CurrentReleaseUpdater, type CurrentReleaseUpdaterDeps } from '../updater/updater';
import { candidateEligibility, candidateId, candidateKey, CODEX_PACKAGE_ASSET, CODEX_RELEASE_HOSTS, discoverManagedCandidate, parseReleaseCandidate, type ManagedCandidate } from '../updater/currentCandidate';
import { verifyManagedCandidate, type CandidateVerificationDeps, type VerifiedCandidateReceipt } from '../updater/candidateVerification';
import { checkAuthenticodeSignatures } from '../../windowsAuthenticode';
import { controlChanges, FakeControlStore, FakeInstanceStore } from './fakeStoresPipeline';
import { buildArchive, codexPackageFiles, fakePowerShell, githubUrl, manualTimers, okResponse, primaryUrl, sha256, testPolicy, until, type PackageFile } from './pipelineFixtures';

import { ManagedCodexActions } from '../../managedCodexActions';
import type { ManagedCodexHost } from '../../cliRuntimeHost';
import { ManagedCodexStore } from '../managedCodexStore';
import { instanceContent } from '../qualify/keyFacts';

const T0 = Date.parse('2026-12-10T00:00:00Z');
const HOUR = 3_600_000;
const MINUTE = 60_000;
const metadata = (version: string, overrides = {}) => Buffer.from(JSON.stringify({
  layoutVersion: 1, version, target: 'x86_64-pc-windows-msvc', variant: 'codex',
  entrypoint: 'bin/codex.exe', resourcesDir: 'codex-resources', pathDir: 'codex-path', ...overrides,
}));
function fixture(version: string, extra: PackageFile[] = [], descriptor = {}) {
  const files = codexPackageFiles(version);
  files.find(file => file.path === 'codex-package.json')!.data = metadata(version, descriptor);
  files.push(...extra);
  const archive = buildArchive(files);
  const digest = sha256(archive);
  const asset = { name: CODEX_PACKAGE_ASSET, browser_download_url: githubUrl(version), size: archive.length, digest: 'sha256:' + digest };
  const release = () => JSON.stringify({ tag_name: 'rust-v' + version, draft: false, prerelease: false, assets: [asset] });
  const sums = digest + '  ' + CODEX_PACKAGE_ASSET + '\r\n';
  return { version, files, archive, digest, asset, release, sums };
}
const stores: FakeInstanceStore[] = [];
const updaters: CurrentReleaseUpdater[] = [];
afterEach(() => {
  for (const updater of updaters.splice(0)) updater.dispose();
  for (const store of stores.splice(0)) store.dispose();
});

async function setup(initial = fixture('0.201.0'), options: { hosts?: string[]; autoMode?: boolean; wrongRole?: boolean; activate?: boolean; observePromoted?: (key: string) => void; activation?: CurrentReleaseUpdaterDeps['onPromoted']; unsupported?: boolean } = {}) {
  const instance = new FakeInstanceStore();
  stores.push(instance);
  const control = new FakeControlStore([], instance);
  await control.initialize();
  const created = await instance.create();
  if (!created.ok) throw new Error('Fixture store unavailable');
  const ref = created.ref;
  await control.publish(controlChanges.enrol(ref.storeId, options.hosts ?? [...CODEX_RELEASE_HOSTS], options.autoMode ?? true));
  const timers = manualTimers(T0);
  const state = { pkg: initial, fail: false, network: false, mismatchSize: false, trusted: true, metadataOffline: false,
    onCandidate: undefined as (() => void) | undefined, beforeMetadata: undefined as (() => Promise<void>) | undefined };
  const shutdown = new HostShutdown();
  const store = new ManagedCodexStore({ control, instances: instance });
  const requests: string[] = [];
  const receipts: VerifiedCandidateReceipt[] = [];
  const ended: DownloadTaskResult[] = [];
  const discoveryFailures: string[] = [];
  const candidates: ManagedCandidate[] = [];
  const power = fakePowerShell('honest');
  const updater = new CurrentReleaseUpdater({
    control, instances: instance, policy: testPolicy([]), host: { os: options.unsupported ? 'linux' : 'win32', arch: 'x64' }, timers,
    windowAllowed: () => state.trusted, shutdown,
    task: {
      fetch: async (url, init) => {
        requests.push(url);
        expect(init.credentials).toBe('omit');
        expect(init.redirect).toBe('manual');
        const pkg = state.pkg;
        if (url === cliLatestVersionUrl('codex-cli')) {
          await state.beforeMetadata?.();
          if (state.metadataOffline) throw Error('Fixture metadata server unavailable');
          return okResponse(Buffer.from(JSON.stringify({ name: '@openai/codex', version: pkg.version })));
        }
        if (url.includes('api.github.com')) return okResponse(Buffer.from(pkg.release()));
        if (url.endsWith('codex-package_SHA256SUMS')) return okResponse(Buffer.from(pkg.sums));
        if (url === primaryUrl(pkg.version) || url === githubUrl(pkg.version)) {
          if (state.network) throw new Error('Fixture network failure');
          if (state.mismatchSize) return okResponse(pkg.archive.subarray(1));
          const bytes = Buffer.from(pkg.archive);
          if (state.fail) bytes[10] ^= 1;
          return okResponse(bytes);
        }
        throw new Error('Unexpected URL');
      },
      hostIdentity: () => ({ pid: 1000, creation: 'fixture' }), ownerLiveness: async () => 'alive', writeRoots: () => [],
      authenticode: power.deps, stopTree: power.stopTree,
      ...(options.wrongRole ? { checkSignatures: async request => ({
        status: 'checked' as const, accepted: true, revoked: false, files: request.files.map(file => ({
          path: file.path, signer: 'openai' as const, accepted: true as const, alternative: 0, signatureType: 'Authenticode' as const, revocation: 'confirmed-online' as const,
        })), counts: { openai: request.files.length, 'microsoft-crt': 0, unsigned: 0 }, unsignedFiles: [], revocation: 'confirmed-online' as const,
      }) } : {}),
    },
    promoteCandidate: async (ref, staging, facts) => {
      receipts.push(facts);
      return instance.promote(ref, staging, facts);
    },
    ...((options.activate || options.observePromoted) ? { onPromoted: async (ref, key, allowed) => {
      options.observePromoted?.(key);
      if (!options.activate) return;
      const qualification = await qualifyVersion({ control, instance, policy: testPolicy([]), host: { os: 'win32', arch: 'x64' }, hostProcess: { pid: 1000, creation: 'fixture' }, now: () => new Date(timers.now()).toISOString(), newToken: newStoreToken, stillAllowed: allowed,
        checkClosure: async (folder, layout) => {
          const files = layout.files.map(file => ({ ...file, sha256: sha256(readFileSync(path.join(folder, ...file.path.split('/')))) }));
          return { ok: true as const, closure: { provider: 'codex-cli' as const, kind: 'package' as const, root: folder, executable: path.join(folder, ...layout.entrypoint.split('/')), executablePath: layout.entrypoint, files, listing: closureListing(files), digest: closureDigest(closureListing(files)) } };
        },
        runManagedProbe: async (_executable, _work, hooks, entry) => { hooks.onSpawned(4242); return { result: 'pass', versionOutput: entry.versionOutput, durationMs: 10 }; },
      }, ref, key, 'qualification');
      return qualification.outcome !== 'ready' ? 'check-failed' : qualification.activation.activated ? 'activated' : 'ready';
    } } : {}),
    ...(options.activation ? { onPromoted: options.activation } : {}),
    onCandidate: candidate => { candidates.push(candidate); state.onCandidate?.(); },
    onTaskEnded: result => ended.push(result),
    onDiscoveryFailure: detail => discoveryFailures.push(detail),
  });
  updaters.push(updater);
  return { updater, control, instance, ref, timers, state, receipts, requests, ended, candidates, discoveryFailures, power, shutdown, store };
}

it('CLIQ-M3 verifies and activates two new current releases under standing enrollment', async () => {
  const f = await setup(fixture('0.221.0'), { activate: true, autoMode: false });
  expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'verified' } });
  const first = f.receipts[0].key;
  expect(f.control.read()).toMatchObject({ snapshot: { record: { active: { key: first }, activationConsents: [] } } });
  expect(f.instance.record(f.ref).probes[first]?.closureDigest).toBe(f.receipts[0].receipt.closureDigest);
  f.state.pkg = fixture('0.222.0');
  expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'verified' } });
  expect(f.control.read()).toMatchObject({ snapshot: { record: { active: { key: f.receipts[1].key }, lastKnownGood: { key: first }, activationConsents: [] } } });
});

it('CLIQ-M3 activates a newly verified same-version artifact without overwriting the old one', async () => {
  const f = await setup(fixture('0.221.0'), { activate: true, autoMode: false });
  expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'verified' } });
  const first = f.receipts[0];
  f.timers.advance(1);
  f.state.pkg = fixture('0.221.0', [{ path: 'codex-resources/new-data.txt', data: Buffer.from('new artifact') }]);
  expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'verified' } });
  const second = f.receipts[1];
  expect(second.key).not.toBe(first.key);
  expect(f.control.read()).toMatchObject({ snapshot: { record: { active: { key: second.key }, lastKnownGood: { key: first.key }, activationConsents: [] } } });
  expect(Object.keys(f.instance.record(f.ref).versions)).toEqual(expect.arrayContaining([first.key, second.key]));
});

it('does not resume qualification of a promoted release while external is selected', async () => {
  const resumed: string[] = [];
  const f = await setup(fixture('0.221.0'), { autoMode: false, observePromoted: key => resumed.push(key) });
  expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'verified' } });
  expect(resumed).toHaveLength(1);
  await f.control.publish(controlChanges.selectExternal());
  await f.updater.updateNow();
  expect(resumed).toHaveLength(1);
});
describe('current-release metadata', () => {
  it('rejects a release marked prerelease even with matching stable version and checksums', () => {
    const f = fixture('0.201.0');
    expect(parseReleaseCandidate(f.version, f.release(), f.sums).version).toBe(f.version);
    const prerelease = JSON.stringify({ ...JSON.parse(f.release()), prerelease: true });
    expect(() => parseReleaseCandidate(f.version, prerelease, f.sums)).toThrow('Release does not match stable Codex version');
  });

  it('strictly matches exact stable version, asset, URL, size and official sums', () => {
    const f = fixture('0.201.0');
    expect(parseReleaseCandidate(f.version, f.release(), f.sums)).toMatchObject({ version: f.version, size: f.archive.length, sha256: f.digest });
    const release = (asset: unknown) => JSON.stringify({ tag_name: 'rust-v' + f.version, draft: false, prerelease: false, assets: [asset] });
    expect(() => parseReleaseCandidate(f.version, release({ ...f.asset, size: CLI_POLICY_LIMITS.maxArtifactBytes + 1 }), f.sums)).toThrow();
    expect(() => parseReleaseCandidate(f.version, release({ ...f.asset, size: 0 }), f.sums)).toThrow();
    expect(() => parseReleaseCandidate(f.version, release({ ...f.asset, browser_download_url: 'https://example.invalid/file' }), f.sums)).toThrow();
    expect(() => parseReleaseCandidate(f.version, release({ ...f.asset, digest: 'sha256:' + 'a'.repeat(64) }), f.sums)).toThrow();
    expect(() => parseReleaseCandidate(f.version, f.release(), f.sums + f.sums)).toThrow();
    expect(() => parseReleaseCandidate(f.version, f.release(), 'a'.repeat(64) + '  other.tar.gz')).toThrow();
    expect(() => parseReleaseCandidate(f.version, JSON.stringify({ ...JSON.parse(f.release()), assets: [f.asset, f.asset] }), f.sums)).toThrow();
    expect(() => parseReleaseCandidate('0.202.0', f.release(), f.sums)).toThrow();
    expect(() => parseReleaseCandidate(f.version, ' '.repeat(300_000) + f.release(), f.sums)).toThrow();
    expect(() => parseReleaseCandidate(f.version, f.release().replace('"draft":false', '"draft":true,"draft":false'), f.sums)).toThrow();
  });

  it('does not fetch an unconsented metadata host, even when called directly', async () => {
    const requests: string[] = [];
    await expect(discoverManagedCandidate({
      signal: new AbortController().signal, allowed: () => false,
      fetch: async url => { requests.push(url); throw new Error('Unexpected request'); },
    })).rejects.toThrow('not allowed');
    expect(requests).toEqual([]);
  });
});

async function verificationFixture() {
  const pkg = fixture('0.201.0');
  const candidate = parseReleaseCandidate(pkg.version, pkg.release(), pkg.sums);
  const instance = new FakeInstanceStore();
  stores.push(instance);
  const created = await instance.create();
  if (!created.ok) throw new Error('Fixture store unavailable');
  const staging = instance.createStaging(created.ref, 'verification-fixture');
  const power = fakePowerShell('honest');
  const deps: CandidateVerificationDeps = {
    fetch: async url => {
      expect(url).toBe(primaryUrl(pkg.version));
      return okResponse(pkg.archive);
    },
    signal: new AbortController().signal, stillAllowed: () => true, consentedHosts: () => CODEX_RELEASE_HOSTS,
    authenticode: power.deps, now: () => T0, ensureUnpackedCapacity: async () => {},
  };
  const resource = pkg.files.find(file => file.path === 'codex-resources/NOTICE.md')!;
  return { candidate, staging, power, deps, resource, resourcePath: path.join(staging.payload, resource.path) };
}

describe('current candidate payload integrity', () => {
  it('rejects a missing data file after extraction before signature checks', async () => {
    const f = await verificationFixture();
    let removed = false;
    await expect(verifyManagedCandidate(f.candidate, f.staging, testPolicy([]), {
      ...f.deps,
      onPhase: phase => {
        if (phase !== 'V3') return;
        expect(readFileSync(f.resourcePath)).toEqual(f.resource.data);
        unlinkSync(f.resourcePath);
        removed = true;
      },
    })).rejects.toThrow('Missing package entries');
    expect(removed).toBe(true);
    expect(f.power.spawned).toHaveLength(0);
  });

  it('rejects changed data bytes after successful signature checks', async () => {
    const f = await verificationFixture();
    let changed = false;
    await expect(verifyManagedCandidate(f.candidate, f.staging, testPolicy([]), {
      ...f.deps,
      checkSignatures: async (request, deps) => {
        const verdict = await checkAuthenticodeSignatures(request, deps);
        expect(verdict).toMatchObject({ status: 'checked', accepted: true, revoked: false });
        expect(readFileSync(f.resourcePath)).toEqual(f.resource.data);
        const bytes = Buffer.from(f.resource.data);
        bytes[0] ^= 1;
        writeFileSync(f.resourcePath, bytes);
        changed = true;
        return verdict;
      },
    })).rejects.toThrow('Payload digest mismatch');
    expect(changed).toBe(true);
    expect(f.power.spawned).toHaveLength(1);
  });
});

describe('prepared current updater with synthetic receipt publication', () => {
  it('marks an older candidate ineligible when a newer release is active', async () => {
    const f = await setup(fixture('0.202.0'));
    expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'verified' } });
    const active = f.receipts[0];
    await f.control.publish(controlChanges.setActive(f.ref.storeId, active.key));
    const control = f.control.read();
    if (control.kind !== 'readable') throw new Error('Fixture control unavailable');
    expect(control.snapshot.record.active).toEqual({ storeId: f.ref.storeId, key: active.key });
    const older = fixture('0.201.0');
    const candidate = parseReleaseCandidate(older.version, older.release(), older.sums);
    expect(candidateEligibility(candidate, control.snapshot.record, f.instance.read(f.ref))).toBe('older');
    const newer = fixture('0.203.0');
    expect(candidateEligibility(parseReleaseCandidate(newer.version, newer.release(), newer.sums), control.snapshot.record, f.instance.read(f.ref))).toBe('eligible');
  });

  it('discovers and verifies two unseen releases and a republished version, retaining distinct digest folders', async () => {
    const f = await setup();
    expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'verified' } });
    const first = f.receipts[0];
    expect(first.receipt).toMatchObject({ schema: 'unodeai.codex-release-receipt/1', storeId: f.ref.storeId, releaseTag: 'rust-v0.201.0', artifactSize: f.state.pkg.archive.length });
    expect(first.receipt.closureDigest).toBe(closureDigest(closureListing(first.receipt.layout.files)));
    expect(first.verification).toMatchObject({ signed: { openai: 1, microsoftCrt: 1 }, unsigned: ['codex-path/rg.exe'] });
    f.state.pkg = fixture('0.202.0', [{ path: 'bin/new.txt', data: Buffer.from('new resource'), signer: 'none', pe: false }]);
    expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'verified' } });
    const second = f.receipts[1];
    expect(second.receipt.layout.files.map(file => file.path)).toContain('bin/new.txt');
    f.state.pkg = fixture('0.202.0', [{ path: 'bin/new.txt', data: Buffer.from('changed resource'), signer: 'none', pe: false }]);
    expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'verified' } });
    const third = f.receipts[2];
    expect(second.key).not.toBe(third.key);
    expect(second.artifactSha256).not.toBe(third.artifactSha256);
    expect(f.instance.record(f.ref).versions[second.key].artifactSha256).toBe(second.artifactSha256);
    expect(f.instance.listVersionFolders(f.ref).sort()).toEqual([first.key, second.key, third.key].sort());
    expect(await f.updater.updateNow()).toEqual({ ran: false, reason: 'already-promoted', version: '0.202.0', key: third.key });
    expect(f.receipts).toHaveLength(3);
    const colliding = { ...f.candidates[1], sha256: second.artifactSha256.slice(0, 16) + 'f'.repeat(48) };
    const control = f.control.read();
    if (control.kind !== 'readable') throw new Error('Fixture control unavailable');
    expect(candidateEligibility(colliding, control.snapshot.record, f.instance.read(f.ref))).toBe('collision');
  });

  it('rejects wrong archive digest before extraction and does not fall back', async () => {
    const f = await setup();
    f.state.fail = true;
    expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'failed', phase: 'V1', failure: 'integrity' } });
    expect(f.requests).not.toContain(githubUrl(f.state.pkg.version));
    expect(f.power.spawned).toHaveLength(0);
    expect(f.receipts).toHaveLength(0);
  });

  it('rejects a short archive before extraction', async () => {
    const f = await setup();
    f.state.mismatchSize = true;
    expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'failed', phase: 'V1', failure: 'integrity' } });
    expect(f.receipts).toHaveLength(0);
  });

  it('refuses the package if the derived inventory would exceed the store cap', async () => {
    const f = await setup();
    f.instance.usage = 3 * 1024 ** 3 - f.state.pkg.archive.length;
    expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'failed', phase: 'V2', failure: 'store-full' } });
    expect(f.receipts).toHaveLength(0);
  });

  it('bounds the derived inventory before extraction', async () => {
    const extra: PackageFile[] = Array.from({ length: CLI_POLICY_LIMITS.maxEntries }, (_, index) => ({
      path: 'bin/extra-' + index, data: Buffer.alloc(0), pe: false, signer: 'none',
    }));
    const f = await setup(fixture('0.201.0', extra));
    expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'failed', phase: 'V2', failure: 'integrity', detail: expect.stringContaining('archive has more than') } });
    expect(f.power.spawned).toHaveLength(0);
  });

  it.each([
    ['traversal', '../bad.txt'], ['case collision', 'BIN/CODEX.EXE'], ['device', 'bin/con.txt'], ['ADS', 'bin/a:b'],
    ['modeled path bound', 'bin/' + 'a'.repeat(90)],
  ])('rejects unsafe archive %s', async (_label, name) => {
    const f = await setup(fixture('0.201.0', [{ path: name, data: Buffer.from('data'), pe: false, signer: 'none' }]));
    expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'failed', phase: 'V2', failure: 'integrity' } });
    expect(f.receipts).toHaveLength(0);
  });

  it.each([{ version: '0.199.0' }, { target: 'aarch64-pc-windows-msvc' }, { entrypoint: 'bin/other.exe' }, { pathDir: '../outside' }])('refuses invalid descriptor %j', async descriptor => {
    const f = await setup(fixture('0.201.0', [], descriptor));
    expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'failed', phase: 'V3', failure: 'integrity' } });
    expect(f.receipts).toHaveLength(0);
  });

  it('requires the signer role on each PE verdict', async () => {
    const f = await setup(fixture('0.201.0'), { wrongRole: true });
    expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'failed', phase: 'V4', failure: 'signature' } });
    expect(f.receipts).toHaveLength(0);
  });

  it('requests only missing host consent and sends no traffic before consent', async () => {
    const f = await setup(fixture('0.201.0'), { hosts: CODEX_RELEASE_HOSTS.filter(host => host !== 'api.github.com') });
    expect(await f.updater.updateNow()).toEqual({ ran: false, reason: 'needs-host-consent', hosts: ['api.github.com'] });
    expect(f.requests).toEqual([]);
  });

  it('auto-off stays local, Update now can verify', async () => {
    const f = await setup(fixture('0.201.0'), { autoMode: false });
    f.updater.start();
    f.timers.advance(48 * HOUR);
    expect(f.requests).toEqual([]);
    expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'verified' } });
  });

  it('retries transient transfer at +1h/+6h and discovers a new release after exhaustion', async () => {
    const f = await setup();
    f.state.network = true;
    f.updater.start();
    f.timers.advance(2 * MINUTE);
    await until(() => f.ended.length === 1);
    expect(f.ended[0]).toMatchObject({ outcome: 'failed', failure: 'network' });
    f.timers.advance(HOUR);
    await until(() => f.ended.length === 2);
    f.timers.advance(6 * HOUR);
    await until(() => f.ended.length === 3);
    expect(f.instance.record(f.ref).schedule.failure).toMatchObject({ attempts: 3 });
    expect(f.instance.record(f.ref).schedule.failure?.retryAt).toBeUndefined();
    const count = f.requests.length;
    f.state.network = false;
    f.state.pkg = fixture('0.202.0');
    f.timers.advance(16 * HOUR);
    await new Promise(resolve => setImmediate(resolve));
    expect(f.requests).toHaveLength(count);
    f.timers.advance(HOUR);
    await until(() => f.ended.length === 4);
    expect(f.ended[3]).toMatchObject({ outcome: 'verified' });
  });

  it('manual check of a republished failed release is eligible immediately under its full digest', async () => {
    const f = await setup();
    f.state.fail = true;
    expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'failed' } });
    const oldId = f.instance.record(f.ref).schedule.failure?.entryId;
    f.state.pkg = fixture('0.201.0', [{ path: 'bin/new.txt', data: Buffer.from('changed bytes'), signer: 'none', pe: false }]);
    f.state.fail = false;
    expect(await f.updater.updateNow()).toMatchObject({ ran: true, result: { outcome: 'verified' } });
    expect(candidateId(f.candidates[1])).not.toBe(oldId);
  });

  it('retains hourly local reread, discovers next release on daily opportunity after integrity failure', async () => {
    const f = await setup();
    f.state.fail = true;
    f.updater.start();
    f.timers.advance(2 * MINUTE);
    await until(() => f.ended.length === 1);
    expect(f.ended[0]).toMatchObject({ outcome: 'failed', failure: 'integrity' });
    expect(f.instance.record(f.ref).schedule.failure?.entryId).toBe(candidateId(f.candidates[0]));
    const calls = f.requests.length;
    f.state.pkg = fixture('0.202.0');
    f.state.fail = false;
    f.timers.advance(23 * HOUR);
    await new Promise(resolve => setImmediate(resolve));
    expect(f.requests).toHaveLength(calls);
    f.timers.advance(HOUR);
    await until(() => f.ended.length === 2);
    expect(f.ended[1]).toMatchObject({ outcome: 'verified' });
    expect(f.receipts[0].key).toBe(candidateKey(f.candidates[1]));
  });
});


describe('Providers manual managed Codex update', () => {
  const host = { os: 'win32', arch: 'x64' };
  const missing = CODEX_RELEASE_HOSTS.filter(name => name !== 'api.github.com');

  function actions(f: Awaited<ReturnType<typeof setup>>, ask: () => Promise<string | undefined> = async () => undefined) {
    const service = new ManagedCodexActions({
      store: f.store, control: f.control, instances: f.instance, updater: f.updater, policy: testPolicy([]),
      ready: Promise.resolve(), storeRefusal: () => undefined,
    } as unknown as ManagedCodexHost, { ask, refresh() {}, formatTime: iso => iso, windowAllowed: () => f.state.trusted });
    service.card(host);
    return service;
  }

  it.each(['disposed', 'untrusted', 'shutting-down', 'suspended', 'control-unusable', 'behind-floor', 'instance-unusable', 'not-enrolled', 'unsupported'] as const)(
    'reports %s from fresh authority without any fetch', async reason => {
      const f = await setup(undefined, { unsupported: reason === 'unsupported' });
      switch (reason) {
        case 'disposed': f.updater.dispose(); break;
        case 'untrusted': f.state.trusted = false; break;
        case 'shutting-down': f.updater.start(); f.shutdown.begin(); break;
        case 'suspended': f.control.suspension = { present: true, readable: false }; break;
        case 'control-unusable': f.control.unusable = { reason: 'control-unreadable', detail: 'invalid' }; break;
        case 'behind-floor': f.control.authority = 'behind-floor'; break;
        case 'instance-unusable': f.instance.makeUnusable(f.ref, 'store-corrupt'); break;
        case 'not-enrolled': expect(await f.store.reset()).toMatchObject({ ok: true, changed: true }); break;
      }
      expect(await f.updater.updateNow()).toEqual({ ran: false, reason });
      expect(f.requests).toEqual([]);
    });

  it('distinguishes local busy and metadata discovery failure', async () => {
    const f = await setup();
    const service = actions(f);
    const metadata = Promise.withResolvers<void>();
    f.state.beforeMetadata = () => metadata.promise;
    const first = service.act('update-now', undefined);
    await until(() => f.requests.length === 1);
    expect(await service.act('update-now', undefined)).toMatchObject({ text: 'Another update is running in this window.' });
    f.state.metadataOffline = true;
    metadata.resolve();
    expect(await first).toMatchObject({ kind: 'error', text: "Couldn't reach the release server." });
    expect(f.requests).toEqual([cliLatestVersionUrl('codex-cli')]);
  });

  it('keeps the manual slot through durable host consent and continues once', async () => {
    const f = await setup(undefined, { hosts: [...missing] });
    const answer = Promise.withResolvers<string>();
    let questions = 0;
    const service = actions(f, () => { questions++; return answer.promise; });
    const progress: string[] = [];
    f.updater.start();
    const update = service.act('update-now', undefined, () => true, text => {
      progress.push(text);
      expect(f.control.read()).toMatchObject({ snapshot: { record: { enrollment: { consentedHosts: expect.arrayContaining(['api.github.com']) } } } });
      expect(f.requests).toEqual([]);
      f.updater.refresh();
    });
    await until(() => questions === 1);
    f.timers.advance(2 * MINUTE);
    expect(await f.updater.updateNow()).toEqual({ ran: false, reason: 'busy' });
    expect(f.requests).toEqual([]);
    answer.resolve('Allow metadata hosts');
    expect(await update).toEqual({ kind: 'ok', text: 'Codex 0.201.0 downloaded and verified.' });
    expect(progress).toEqual(['Allowed. Updating…']);
    expect(f.requests.filter(url => url === cliLatestVersionUrl('codex-cli'))).toHaveLength(1);
    expect(questions).toBe(1);
  });

  it.each(['declined', 'selection-changed', 'paused', 'reset-during-consent', 'grant-superseded', 'grant-write-failed'] as const)(
    'keeps the click bound to its consent decision when %s', async race => {
      const f = await setup(undefined, { hosts: [...missing], autoMode: false });
      const answer = Promise.withResolvers<string | undefined>();
      let shown = false;
      let generationCurrent = true;
      const service = actions(f, () => { shown = true; return answer.promise; });
      const update = service.act('update-now', undefined, () => generationCurrent, () => {
        if (race === 'grant-superseded') void f.control.publish(controlChanges.autoMode(true));
      });
      await until(() => shown);
      if (race === 'paused') f.control.suspension = { present: true, readable: false };
      if (race === 'selection-changed') generationCurrent = false;
      if (race === 'reset-during-consent') {
        expect(await f.store.reset()).toMatchObject({ ok: true, changed: true });
        const replacement = await f.instance.create();
        if (!replacement.ok) throw Error('Could not build replacement fixture');
        expect(await f.control.publish(controlChanges.enrol(replacement.ref.storeId, [...missing], false))).toMatchObject({ outcome: 'published' });
      }
      if (race === 'grant-write-failed') f.control.beforeCommit = () => { throw Error('Fixture write failure'); };
      answer.resolve(race === 'declined' ? undefined : 'Allow metadata hosts');
      const result = await update;
      if (race === 'declined') expect(result).toEqual({ kind: 'cancelled', text: 'Release server access declined.' });
      else if (race === 'grant-write-failed') expect(result).toEqual({ kind: 'error', text: "Couldn't save release server access." });
      else if (race === 'paused') expect(result).toEqual({ kind: 'denied', text: 'Paused in every window.' });
      else expect(result.kind).toBe('stale');
      expect(f.requests).toEqual([]);
      if (race !== 'grant-superseded') {
        expect(f.control.read()).toMatchObject({ snapshot: { record: { enrollment: { consentedHosts: missing } } } });
      }
    });

  it('cannot fetch after a metadata candidate belongs to a superseded enrollment', async () => {
    const f = await setup();
    f.state.onCandidate = () => { void f.control.publish(controlChanges.removeHost('api.github.com')); };
    expect(await f.updater.updateNow()).toEqual({ ran: false, reason: 'no-current-candidate' });
    expect(f.requests).not.toContain(primaryUrl(f.state.pkg.version));
  });

  it('distinguishes another window holding the candidate download', async () => {
    const f = await setup();
    const candidate = parseReleaseCandidate(f.state.pkg.version, f.state.pkg.release(), f.state.pkg.sums);
    const token = newStoreToken();
    await f.instance.publish(f.ref, { label: 'fixture other-window download', apply: current => ({
      ...instanceContent(current), stagingIntents: { ...current.stagingIntents, [token]: {
        key: candidateKey(candidate), owner: { pid: 1999, creation: 'another fixture' }, startedAt: new Date(T0).toISOString(),
      } },
    }) });
    expect(await actions(f).act('update-now', undefined)).toMatchObject({ text: 'Another window is updating Codex.' });
    expect(f.requests).not.toContain(primaryUrl(f.state.pkg.version));
  });

  it('only calls the exact running candidate up to date', async () => {
    const f = await setup(undefined, { activate: true });
    const service = actions(f);
    expect(await service.act('update-now', undefined)).toEqual({ kind: 'ok', text: 'Codex 0.201.0 verified and ready for new sessions.' });
    expect(await service.act('update-now', undefined)).toEqual({ kind: 'no-change', text: 'Already up to date (0.201.0).' });
    await f.control.publish(controlChanges.selectExternal());
    service.card(host);
    expect(await service.act('update-now', undefined)).toEqual({ kind: 'no-change', text: 'Codex 0.201.0 is already downloaded and verified.' });
  });

  it('reports qualification failure even though the download is verified', async () => {
    const f = await setup(undefined, { activation: async () => 'check-failed' });
    expect(await actions(f).act('update-now', undefined)).toEqual({ kind: 'error', text: 'Codex 0.201.0 verified, but its start check did not pass.' });
    expect(f.receipts).toHaveLength(1);
  });

  it('distinguishes older, disabled and conflicting releases', async () => {
    const f = await setup(fixture('0.202.0'), { activate: true });
    const service = actions(f);
    await service.act('update-now', undefined);
    f.state.pkg = fixture('0.201.0');
    expect(await f.updater.updateNow()).toEqual({ ran: false, reason: 'nothing-newer' });
    f.state.pkg = fixture('0.202.0');
    const key = f.receipts[0].key;
    const facts = f.instance.record(f.ref).versions[key];
    await f.instance.publish(f.ref, { label: 'fixture conflicting digest', apply: record => ({
      ...instanceContent(record), versions: { ...record.versions, [key]: { ...facts, artifactSha256: 'f'.repeat(64) } },
    }) });
    expect(await f.updater.updateNow()).toEqual({ ran: false, reason: 'collision' });
    expect(await f.control.publish(controlChanges.disable(f.ref.storeId, key, 'policy-bad'))).toMatchObject({ outcome: 'published' });
    expect(await f.updater.updateNow()).toEqual({ ran: false, reason: 'disabled' });
  });

  it('refuses forged managed actions and version keys against the last offer', async () => {
    const f = await setup();
    let questions = 0;
    const service = actions(f, async () => { questions++; return 'Reset managed Codex'; });
    expect(await service.act('reset', '0.201.0-win32-x64-1234567890123456')).toMatchObject({ kind: 'stale' });
    expect(await service.act('use-managed', undefined)).toMatchObject({ kind: 'stale' });
    expect(await service.act('set-up' as never, undefined)).toMatchObject({ kind: 'stale' });
    expect(questions).toBe(0);
    expect(f.requests).toEqual([]);
  });
});
