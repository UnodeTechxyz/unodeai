import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  window: { createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }) },
  StatusBarAlignment: { Right: 2 },
  ThemeColor: class {},
  QuickPickItemKind: { Separator: -1 },
}));

import { bindWorkspaceRootIdentity, type WorkspaceRootBinding } from '../WorkspaceRootIdentity';
import { ROOT_STATE_PREFIX, RootScopedWorkspaceState, type KeyedWorkspaceMemento } from '../RootScopedWorkspaceState';
import { PROJECT_COMMAND_APPROVALS_V2_KEY, ProjectCommandApprovals } from '../../settings/ProjectCommandApprovals';
import { type WorkspaceIdentityFileSystem } from '../../security/PhysicalControlIdentity';
import { PreChangeCheckpoints, rawCheckpointLocation, legacyRawCheckpointLocation } from '../../backend/PreChangeCheckpoints';
import { RawCheckpointStore } from '../../backend/RawCheckpointStore';
import { SpendHost, type SpendHostDeps } from '../../host/SpendHost';
import { FileSpendLedger } from '../SpendStore';
import { readHostVerificationPolicy } from '../../host/HostCompletionVerification';
import { sameVerificationBinding } from '../../backend/CompletionVerificationPolicy';

const upper = '/w/App';
const lower = '/w/app';
const approval = { grammar: 'posix', template: 'npm test' } as const;
const absent = () => Object.assign(new Error('fixture entry absent'), { code: 'ENOENT' });

function fixture(platform: 'linux' | 'darwin', mode: 'sensitive' | 'insensitive' | 'unknown',
  extra: readonly string[] = [], sensitiveAncestor = false) {
  const entries = new Map<string, bigint>([['/', 1n], ['/w', 2n], [upper, 3n],
    ...(mode === 'sensitive' ? [[lower, 4n] as const] : []),
    ...extra.map((name, i) => [name, BigInt(10 + i)] as const)]);
  const canonical = (name: string) => {
    const matched = [...entries.keys()].find(key => mode === 'sensitive' || (sensitiveAncestor && path.posix.dirname(key) === '/')
      ? key === name : key.toLowerCase() === name.toLowerCase());
    if (matched === undefined) throw absent();
    return matched;
  };
  const stat = (name: string) => ({ dev: 7n, ino: entries.get(canonical(name))!, isDirectory: () => true, isSymbolicLink: () => false });
  const io: WorkspaceIdentityFileSystem = {
    nativePath: vi.fn(name => platform === 'linux' ? (canonical(name), name) : canonical(name)),
    stat: vi.fn(stat), lstat: vi.fn(stat),
    names: vi.fn(directory => mode === 'unknown' ? [] : [...entries.keys()]
      .filter(key => key !== '/' && path.posix.dirname(key) === canonical(directory)).map(key => path.posix.basename(key))),
  };
  return { bind: (root: string) => bindWorkspaceRootIdentity(root, { platform, fileSystem: io }), io };
}

function memory(initial: Record<string, unknown> = {}) {
  const values = new Map(Object.entries(initial));
  const backing: KeyedWorkspaceMemento = {
    get: (<T>(key: string, fallback?: T) => values.has(key) ? values.get(key) : fallback) as KeyedWorkspaceMemento['get'],
    update: async (key, value) => { if (value === undefined) values.delete(key); else values.set(key, value); },
    keys: () => [...values.keys()],
  };
  return { backing, values };
}

const oldId = (root: string, paths = path.posix) => createHash('sha256')
  .update(paths.resolve(root).replace(/\\/g, '/').replace(/\/$/, '').toLowerCase()).digest('hex');

function approvalStore(backing: KeyedWorkspaceMemento, bound: WorkspaceRootBinding) {
  const state = new RootScopedWorkspaceState(backing, bound.root, () => true, bound);
  return { state, approvals: new ProjectCommandApprovals(state, () => bound.root, bound) };
}

function spendHost(storage: string, bound: WorkspaceRootBinding) {
  const deps: SpendHostDeps = {
    context: { globalStorageUri: { fsPath: storage } } as SpendHostDeps['context'],
    primaryRoot: bound.root, rootIdentity: bound,
    log() {}, resolveRoute: () => undefined, agentName: () => undefined, stopRequest: () => 0,
    readUserSetting: (_key, fallback) => fallback, writeUserSetting: async () => {},
    refreshAccountPrices: async () => {}, pricingUrl: () => undefined,
    metadataFetch: async () => { throw new Error('no metadata calls'); }, ensureMetadataConsent: async () => false,
    postChatNotice: () => false, refreshViews() {}, openDashboard: async () => {}, openSettingsSpend() {},
  };
  const host = new SpendHost(deps);
  return { host, ledger: (host as unknown as { ledger: FileSpendLedger }).ledger };
}

async function verification(bound: WorkspaceRootBinding) {
  const result = await readHostVerificationPolicy({ workspaceRoot: () => bound.root, rootIdentity: bound,
    agentSkills: () => [], readTeam: async () => ({ completionVerification: { mode: 'command', command: 'npm test' } }),
    configuration: () => ({ inspect: () => undefined }) });
  if (result.kind !== 'resolved') throw new Error('expected resolved policy');
  return result.effective.binding;
}

describe.each(['linux', 'darwin'] as const)('C4 %s injected identity', platform => {
  it.each(['sensitive', 'insensitive', 'unknown'] as const)(
    '%s: real approvals, workspace state, raw checkpoints, spend and verification share only verified roots', async mode => {
      const { bind, io } = fixture(platform, mode);
      const a = bind(upper); const b = bind(lower);
      const share = mode === 'insensitive';
      const { backing } = memory();
      const first = approvalStore(backing, a); const second = approvalStore(backing, b);
      const probeCount = vi.mocked(io.stat).mock.calls.length;
      await first.state.update('roam.agents', ['first']);
      await first.approvals.enableExecution([approval]);
      expect(second.state.get('roam.agents')).toEqual(share ? ['first'] : undefined);
      expect(second.approvals.list()).toEqual(share ? [approval] : []);
      expect(second.approvals.isExecutionEnabled()).toBe(share);
      await second.state.update('roam.agents', ['second']);
      expect(first.state.get('roam.agents')).toEqual(share ? ['second'] : ['first']);
      expect(sameVerificationBinding(await verification(a), await verification(b))).toBe(share);

      const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-c4-'));
      const spendA = spendHost(storage, a); const spendB = spendHost(storage, b);
      try {
        const locA = rawCheckpointLocation(storage, upper, a);
        const locB = rawCheckpointLocation(storage, lower, b);
        const checkpoint = new PreChangeCheckpoints({
          open: async () => (await RawCheckpointStore.open(locA)).store, isRequestRunning: () => false,
        });
        const target = path.join(storage, 'target.txt');
        const captured = await checkpoint.capture({ agentId: 'dev', path: 'target.txt', target, physical: target, bytes: Buffer.from('first') });
        if (captured.status !== 'kept') throw new Error(captured.reason);
        await captured.checkpoint.settle({ kind: 'committed', after: { exists: false } });
        const reopened = (await RawCheckpointStore.open(locB)).store;
        expect(!!reopened.get(captured.checkpoint.id)).toBe(share);

        await spendA.ledger.open(); await spendB.ledger.open();
        await spendA.ledger.append({ kind: 'usage-unit-start', usageUnitId: 'unit-a', requestId: 'r',
          agentId: 'pm', connectionId: 'unode', modelId: 'm', providerAttempts: 1 }, 'start:unit-a:1');
        await spendB.ledger.refresh();
        expect(spendB.ledger.snapshot().events.map(row => row.event.eventId)).toEqual(share ? ['start:unit-a:1'] : []);
        await spendB.ledger.append({ kind: 'usage-unit-start', usageUnitId: 'unit-b', requestId: 'r',
          agentId: 'pm', connectionId: 'unode', modelId: 'm', providerAttempts: 1 }, 'start:unit-b:1');
        await spendA.ledger.refresh();
        expect(spendA.ledger.snapshot().events.map(row => row.event.eventId).sort()).toEqual(share ? ['start:unit-a:1', 'start:unit-b:1'] : ['start:unit-a:1']);
        expect(vi.mocked(io.stat).mock.calls.length).toBe(probeCount); // no caller probes again
      } finally {
        await spendA.ledger.dispose(); await spendB.ledger.dispose();
        spendA.host.dispose(); spendB.host.dispose();
        await fs.rm(storage, { recursive: true, force: true });
      }
    });

  it.each(['sensitive', 'insensitive', 'unknown'] as const)(
    '%s: 0.9.112 legacy state and authority copied only with proof; original immutable and reset never resurrects it', async mode => {
      const { bind } = fixture(platform, mode);
      const legacyId = oldId(upper);
      const prefix = ROOT_STATE_PREFIX + legacyId + '.';
      const legacy = { version: 2, workspaceId: legacyId, executionEnabled: true, approvals: [approval] };
      const original = JSON.stringify(legacy);
      const { backing, values } = memory({ [prefix + 'roam.agents']: ['legacy'], [prefix + PROJECT_COMMAND_APPROVALS_V2_KEY]: legacy });
      const bound = bind(upper);
      const first = approvalStore(backing, bound);
      await first.state.importProvenRootState();
      const inherit = mode === 'insensitive';
      expect(first.state.get('roam.agents')).toEqual(inherit ? ['legacy'] : undefined);
      expect(first.approvals.list()).toEqual(inherit ? [approval] : []);
      expect(first.approvals.isExecutionEnabled()).toBe(inherit);
      const second = approvalStore(backing, bind(lower));
      await second.state.importProvenRootState();
      expect(second.approvals.list()).toEqual(inherit ? [approval] : []);
      await first.approvals.enableExecution([{ grammar: 'posix', template: 'git status' }]);
      expect(JSON.stringify(values.get(prefix + PROJECT_COMMAND_APPROVALS_V2_KEY))).toBe(original);
      expect(values.get(prefix + 'roam.agents')).toEqual(['legacy']);
      for (const key of first.state.keys()) await first.state.update(key, undefined);
      const reloaded = approvalStore(backing, bind(upper));
      await reloaded.state.importProvenRootState();
      expect(reloaded.approvals.list()).toEqual([]);
      expect(reloaded.state.get('roam.agents')).toBeUndefined();
      expect(JSON.stringify(values.get(prefix + PROJECT_COMMAND_APPROVALS_V2_KEY))).toBe(original);
    });

  it.each(['sensitive', 'insensitive', 'unknown'] as const)(
    '%s: approval record itself must have a proven workspace owner, even in a directly supplied memento', async mode => {
      const bound = fixture(platform, mode).bind(upper);
      const record = { version: 2, workspaceId: oldId(upper), executionEnabled: true, approvals: [approval] };
      const { backing } = memory({ [PROJECT_COMMAND_APPROVALS_V2_KEY]: record });
      const approvals = new ProjectCommandApprovals(backing, () => upper, bound);
      expect(approvals.list()).toEqual(mode === 'insensitive' ? [approval] : []);
      expect(approvals.isExecutionEnabled()).toBe(mode === 'insensitive');
    });

  it('insensitive final naming location does not prove legacy ownership through a sensitive ancestor', async () => {
    const { bind } = fixture(platform, 'insensitive', [], true);
    expect(bind(upper).id).toBe(bind(lower).id);
    expect(bind(upper).legacyId).toBeUndefined();
  });

  it('a competing literal backslash path invalidates legacy ownership, without conflating new roots', () => {
    const { bind } = fixture(platform, 'insensitive', ['/w\\App']);
    expect(bind(upper).legacyId).toBeUndefined();
    expect(bind(upper).id).not.toBe(bind('/w\\App').id);
  });

  it('a bounded partial listing may prove new directory aliases but not the entire old folded namespace', () => {
    const { bind } = fixture(platform, 'insensitive', Array.from({ length: 32 }, (_, i) => `/w/Entry-${i}`));
    expect(bind(upper).id).toBe(bind(lower).id);
    expect(bind(upper).legacyId).toBeUndefined();
  });

  it('never re-imports old state on a later activation after a no-proof activation used the same new key', async () => {
    const legacyId = oldId(lower);
    const prefix = ROOT_STATE_PREFIX + legacyId + '.';
    const old = { version: 2, workspaceId: legacyId, executionEnabled: true, approvals: [approval] };
    const { backing, values } = memory({ [prefix + PROJECT_COMMAND_APPROVALS_V2_KEY]: old });
    const unknown = fixture(platform, 'unknown').bind(lower);
    const proven = fixture(platform, 'insensitive').bind(lower);
    expect(unknown.id).toBe(proven.id);
    const first = approvalStore(backing, unknown);
    await first.state.importProvenRootState();
    expect(first.approvals.list()).toEqual([]);
    const next = approvalStore(backing, proven);
    await next.state.importProvenRootState();
    expect(next.approvals.list()).toEqual([]);
    expect(values.get(prefix + PROJECT_COMMAND_APPROVALS_V2_KEY)).toEqual(old);
  });

  it.each(['sensitive', 'insensitive', 'unknown'] as const)('%s: old raw checkpoints are import-only with proof', async mode => {
    const { bind } = fixture(platform, mode);
    const bound = bind(upper);
    const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-c4-legacy-raw-'));
    try {
      const legacyId = oldId(upper);
      const oldLocation = { directory: path.join(storage, 'checkpoints', 'raw-v1', legacyId), workspaceId: legacyId };
      const old = (await RawCheckpointStore.open(oldLocation)).store;
      const checkpoint = new PreChangeCheckpoints({ open: async () => old, isRequestRunning: () => false });
      const target = path.join(storage, 'target.txt');
      const capture = await checkpoint.capture({ agentId: 'dev', path: 'target.txt', target, physical: target, bytes: Buffer.from('old') });
      if (capture.status !== 'kept') throw new Error(capture.reason);
      await capture.checkpoint.settle({ kind: 'committed', after: { exists: false } });
      const index = path.join(oldLocation.directory, 'index.json');
      const bytes = await fs.readFile(index);
      const payload = path.join(oldLocation.directory, 'payloads', capture.checkpoint.id + '.bin');
      const oldPayload = await fs.readFile(payload);
      const current = (await RawCheckpointStore.open(rawCheckpointLocation(storage, upper, bound))).store;
      const source = legacyRawCheckpointLocation(storage, bound);
      const imported = source ? await current.importLegacyEntries(source, [capture.checkpoint.id]) : [];
      expect(imported).toEqual(mode === 'insensitive' ? [capture.checkpoint.id] : []);
      if (imported.length) expect(await current.remove(capture.checkpoint.id)).toBe(true);
      expect(await fs.readFile(index)).toEqual(bytes);
      expect(await fs.readFile(payload)).toEqual(oldPayload);
    } finally { await fs.rm(storage, { recursive: true, force: true }); }
  });
});

it('Windows retains the exact 0.9.112 identity and loads the existing namespace and approval record', async () => {
  const a = bindWorkspaceRootIdentity('/Projects/App', { platform: 'win32' });
  const b = bindWorkspaceRootIdentity('/projects/app', { platform: 'win32' });
  const id = oldId('/Projects/App', path.win32);
  expect(a.id).toBe(id); expect(b.id).toBe(id);
  const prefix = ROOT_STATE_PREFIX + id + '.';
  const record = { version: 2, workspaceId: id, executionEnabled: true, approvals: [approval] };
  const { backing, values } = memory({ [prefix + PROJECT_COMMAND_APPROVALS_V2_KEY]: record, [prefix + 'roam.agents']: ['legacy'] });
  const store = approvalStore(backing, b);
  await store.state.importProvenRootState();
  expect(store.approvals.list()).toEqual([approval]);
  expect(store.approvals.isExecutionEnabled()).toBe(true);
  expect(store.state.get('roam.agents')).toEqual(['legacy']);
  expect(values.size).toBe(2);
  await store.approvals.approve({ grammar: 'posix', template: 'git status' });
  expect(values.get(prefix + PROJECT_COMMAND_APPROVALS_V2_KEY)).toMatchObject({ workspaceId: id, approvals: [approval, { grammar: 'posix', template: 'git status' }] });
});

it.each(['win32', 'linux', 'darwin'] as const)('%s: existing spend shards survive the identity upgrade', async platform => {
  const bound = platform === 'win32' ? bindWorkspaceRootIdentity(upper, { platform }) : fixture(platform, 'sensitive').bind(upper);
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-c4-legacy-spend-'));
  const legacyId = oldId(upper, platform === 'win32' ? path.win32 : path.posix);
  const old = new FileSpendLedger({ root: path.join(storage, 'spend', 'v1', legacyId), hostEpoch: 'legacy-host', pollMs: 0 });
  const host = spendHost(storage, bound);
  try {
    await old.open();
    const recorded = await old.append({ kind: 'usage-unit-start', usageUnitId: 'legacy-unit', requestId: 'r',
      agentId: 'pm', connectionId: 'unode', modelId: 'm', providerAttempts: 1 }, 'start:legacy-unit:1');
    await old.dispose();
    const shard = path.join(old.root, 'shards', recorded.segment + '.ndjson');
    const before = await fs.readFile(shard);
    await host.ledger.open();
    expect(host.ledger.snapshot().events.map(row => row.event.eventId)).toEqual(platform === 'win32' ? ['start:legacy-unit:1'] : []);
    expect(await fs.readFile(shard)).toEqual(before);
  } finally {
    await old.dispose(); await host.ledger.dispose(); host.host.dispose();
    await fs.rm(storage, { recursive: true, force: true });
  }
});
