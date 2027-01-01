import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfig, Message } from '../../types';

const state = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  files: new Map<string, Uint8Array>(),
  updates: [] as Array<{ key: string; value: unknown }>,
}));

vi.mock('vscode', () => ({
  Uri: {
    file: (fsPath: string) => ({ fsPath, scheme: 'file' }),
    joinPath: (base: { fsPath: string }, ...parts: string[]) => ({ fsPath: [base.fsPath, ...parts].join('/') }),
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: '/workspace' } }],
    fs: {
      createDirectory: vi.fn(async () => {}),
      writeFile: vi.fn(async (uri: { fsPath: string }, data: Uint8Array) => { state.files.set(uri.fsPath, data); }),
      readFile: vi.fn(async (uri: { fsPath: string }) => {
        const value = state.files.get(uri.fsPath);
        if (!value) {
          throw Object.assign(new Error('File not found'), { code: 'FileNotFound' });
        }
        return value;
      }),
    },
  },
  window: { showWarningMessage: vi.fn() },
}));

import { migrateAgentConfigOrRepair } from '../../routes/RouteMigration';
import { CUSTOM_GATEWAY_ID, CUSTOM_GATEWAY_SECRET_REF, customGatewayResolver } from '../../routes/__tests__/customGatewayFixture';
import { RunLedger, type RunRecord } from '../../observability/RunLedger';
import { PersistenceManager } from '../PersistenceManager';
import * as vscode from 'vscode';
import { approvalKey } from '../../mcp/McpApproval';

function context() {
  return {
    workspaceState: {
      get: <T>(key: string, fallback?: T): T | undefined => state.values.has(key)
        ? state.values.get(key) as T
        : fallback,
      update: async (key: string, value: unknown) => {
        state.updates.push({ key, value });
        if (value === undefined) {
          state.values.delete(key);
        } else {
          state.values.set(key, value);
        }
      },
      keys: () => [...state.values.keys()],
    },
  } as any;
}

function legacyCustomAgent(id = 'legacy-custom'): AgentConfig {
  return {
    id,
    name: 'Legacy Custom',
    role: 'custom',
    skill: 'read',
    provider: { providerId: 'custom', apiKeySecretName: 'CUSTOM_API_KEY' },
    model: 'legacy-model',
    backend: 'openai-compat',
    baseUrl: 'https://legacy.example/v1',
    route: { routeVersion: 1, kind: 'openai-compatible', connectionId: 'custom', modelId: 'legacy-model' },
    systemPrompt: 'Legacy migration fixture.',
    autoApprove: false,
    allowedTools: ['read'],
  };
}

function addedAgent(): AgentConfig {
  return {
    id: 'new-agent',
    name: 'New agent',
    role: 'reviewer',
    skill: 'read',
    provider: { providerId: 'roam', apiKeySecretName: 'ROAM_API_KEY' },
    model: 'deepseek-v4-flash',
    backend: 'openai-compat',
    systemPrompt: 'Review.',
    autoApprove: false,
    allowedTools: ['read'],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.values.clear();
  state.files.clear();
  state.updates.length = 0;
});

describe('run maintenance sources', () => {
  const host = { hostInstanceId: 'local', epoch: 'local-epoch' };
  const foreign = { hostInstanceId: 'peer', epoch: 'peer-epoch' };
  const baseline = 'roam.runs.merged.v8';
  const legacy = 'roam.runs';
  const ownKey = 'roam.runs.host.local';
  const peerKey = 'roam.runs.host.peer';
  const at = (ms: number) => new Date(Date.UTC(2026, 11, 20) + ms).toISOString();

  function fixture(cloneReads = false) {
    const ctx = context();
    const { get: read, update: write } = ctx.workspaceState;
    const get = vi.spyOn(ctx.workspaceState, 'get');
    if (cloneReads) get.mockImplementation((key, fallback) => structuredClone(read(key, fallback)));
    const update = vi.spyOn(ctx.workspaceState, 'update');
    const manager = new PersistenceManager(ctx, undefined, undefined, host, undefined, undefined, true);
    return { manager, get, update, write };
  }

  function delegation(identity: typeof host, handle: string): RunRecord[] {
    const ledger = new RunLedger([], { host: identity });
    ledger.recordDelegationDispatched({ coordinatorId: 'pm', handle, requestedAgent: 'dev', agentId: 'dev',
      dispatchedAt: at(0), instruction: 'Synthetic task', originCorrelationId: handle });
    return ledger.snapshot();
  }

  function freeze<T>(value: T): T {
    if (value && typeof value === 'object') {
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    }
    return value;
  }

  it('does not rewrite the cleared legacy shard after persistence resumes following Reset', async () => {
    const { manager } = fixture();
    const live = new RunLedger(delegation(host, 'cleared-request'), { host });
    await manager.saveRuns(live.snapshot());
    await manager.resetWorkspaceState(() => live.clearRunHistory());
    manager.resumePersistenceAfterResetFailure();
    await manager.refreshRunLedger(live, at(35_000));
    expect(await manager.loadRuns(at(35_000))).toEqual([]);
  });

  it('primes frozen sources, skips only stable identities, and forgets removed sources or a replaced ledger', async () => {
    const { manager, get, update } = fixture();
    const peer = freeze(delegation(foreign, 'peer-row'));
    const legacyRuns = freeze(delegation(foreign, 'legacy-row'));
    state.values.set(peerKey, peer);
    state.values.set(legacy, legacyRuns);
    const live = await manager.restoreRunLedger(at(0), { host });
    const merge = vi.spyOn(live, 'mergePersistedRuns');
    const local = freeze(delegation(host, 'authoritative-live'));
    live.mergePersistedRuns(local);
    await manager.saveRuns(local);
    merge.mockClear(); get.mockClear(); update.mockClear();
    await manager.refreshRunLedger(live, at(5_000));
    expect(merge).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalledWith(ownKey);
    expect(update).not.toHaveBeenCalled();

    state.values.set(peerKey, freeze(structuredClone(peer)));
    await manager.refreshRunLedger(live, at(10_000));
    expect(merge).toHaveBeenCalledExactlyOnceWith(state.values.get(peerKey));
    expect(live.snapshot().flatMap(run => run.delegations.map(row => row.handle)))
      .toEqual(expect.arrayContaining(['peer-row', 'legacy-row', 'authoritative-live']));
    merge.mockClear();
    state.values.delete(peerKey);
    state.values.delete(legacy);
    await manager.refreshRunLedger(live, at(12_000));
    expect(merge).not.toHaveBeenCalled();
    state.values.set(peerKey, peer);
    state.values.set(legacy, legacyRuns);
    await manager.refreshRunLedger(live, at(15_000));
    expect(merge.mock.calls).toEqual([[peer], [state.values.get(baseline)], [legacyRuns]]);
    const replacement = new RunLedger([], { host });
    await manager.refreshRunLedger(replacement, at(16_000));
    expect(replacement.get(peer[0].id)).toBeDefined();
    await manager.resetWorkspaceState();
    update.mockClear();
    await manager.refreshRunLedger(live, at(35_000));
    expect(update).not.toHaveBeenCalled();
    expect(state.values.size).toBe(0);
  });

  it('matches full restore on a copied read and incorporates a foreign disposition without trusting an older own row', async () => {
    const { manager, get } = fixture(true);
    const local = delegation(host, 'local-row');
    const peer = delegation(foreign, 'peer-row');
    state.values.set(peerKey, peer);
    const live = await manager.restoreRunLedger(at(0), { host });
    live.mergePersistedRuns(local);
    live.recordHostHeartbeat(at(5_000));
    await manager.saveRuns(local);
    const changed = structuredClone(peer);
    changed[0].delegations[0].dispositions.push({
      handle: 'peer-row', agentId: 'dev', disposition: 'abandoned', recordedAt: at(5_000), outcome: 'no-evidence',
    });
    state.values.set(peerKey, freeze(changed));
    const expected = new RunLedger(live.snapshot(), { host });
    expected.mergePersistedRuns(await manager.loadRuns(at(5_000)));
    get.mockClear();
    await manager.refreshRunLedger(live, at(5_000));
    expect(live.snapshot()).toEqual(expected.snapshot());
    expect(live.get(local[0].id)?.delegations[0].owner?.heartbeatAt).toBe(at(5_000));
    expect(live.get(peer[0].id)?.delegations[0].dispositions).toMatchObject([{ disposition: 'abandoned' }]);
    expect(get).not.toHaveBeenCalledWith(ownKey);
  });

  it('waits for the unchanged shard deadline and a durable baseline before collecting', async () => {
    const { manager, get, update, write } = fixture();
    const peer = freeze(delegation(foreign, 'expiring'));
    const own = delegation(host, 'own');
    state.values.set(peerKey, peer);
    const live = await manager.restoreRunLedger(at(0), { host });
    live.mergePersistedRuns(own);
    live.recordHostHeartbeat(at(29_999));
    await manager.saveRuns(live.snapshot());
    get.mockClear(); update.mockClear();
    await manager.refreshRunLedger(live, at(29_999));
    expect(update).not.toHaveBeenCalled();
    expect(get.mock.calls.filter(([key]) => key === peerKey)).toHaveLength(1);
    let finish!: () => void;
    const ack = new Promise<void>(resolve => { finish = resolve; });
    update.mockImplementation(async (key, value) => {
      if (key === baseline) await ack;
      await write(key, value);
    });
    const expected = new RunLedger([], { host });
    for (const snapshot of [state.values.get(ownKey), peer, state.values.get(baseline)]) {
      if (Array.isArray(snapshot)) expected.mergePersistedRuns(snapshot);
    }
    const refresh = manager.refreshRunLedger(live, at(30_000));
    await Promise.resolve();
    expect(update).toHaveBeenCalledWith(baseline, expected.snapshot());
    expect(state.values.get(peerKey)).toBe(peer);
    finish();
    await refresh;
    expect(state.values.get(baseline)).toEqual(expected.snapshot());
    expect(state.values.has(peerKey)).toBe(false);
    expect(state.values.has(ownKey)).toBe(true);
    expect(get).not.toHaveBeenCalledWith(ownKey);
  });

  it('keeps the shard when a baseline write fails and when a resumed writer changes the reread', async () => {
    const { manager, update, write } = fixture();
    const peer = freeze(delegation(foreign, 'resumed'));
    state.values.set(peerKey, peer);
    const live = await manager.restoreRunLedger(at(0), { host });
    // Make the baseline differ so both refreshes need to publish it.
    state.values.delete(baseline);
    update.mockImplementationOnce(async (key, value) => {
      await write(key, value);
      throw new Error('Synthetic baseline failure after local update');
    });
    await expect(manager.refreshRunLedger(live, at(30_000))).rejects.toThrow('Synthetic baseline failure');
    expect(state.values.get(peerKey)).toBe(peer);
    expect(live.reconcileRestoredActiveDelegations(at(30_000))).toHaveLength(1);
    const resumed = structuredClone(peer);
    resumed[0].delegations[0].owner!.heartbeatAt = at(30_001);
    update.mockImplementation(async (key, value) => {
      await write(key, value);
      if (key === baseline) state.values.set(peerKey, resumed);
    });
    await manager.refreshRunLedger(live, at(30_001));
    expect(state.values.get(peerKey)).toBe(resumed);
    await manager.refreshRunLedger(live, at(30_002));
    expect(live.get(peer[0].id)?.delegations[0]).toMatchObject({
      state: 'active', owner: { heartbeatAt: at(30_001) },
    });
  });

  it('keeps a still-expired shard if its reread has a new terminal fact', async () => {
    const { manager, update, write } = fixture();
    const peer = freeze(delegation(foreign, 'expiring'));
    state.values.set(peerKey, peer);
    const live = await manager.restoreRunLedger(at(0), { host });
    state.values.delete(baseline);
    const changed = structuredClone(peer);
    changed[0].activity.push({ timestamp: at(29_999), from: 'dev', to: 'pm', type: 'chat.log', content: 'Late result' });
    update.mockImplementation(async (key, value) => {
      await write(key, value);
      if (key === baseline) state.values.set(peerKey, changed);
    });
    await manager.refreshRunLedger(live, at(30_000));
    expect(state.values.get(peerKey)).toBe(changed);
    expect(live.get(peer[0].id)?.activity.every(row => row.content !== 'Late result')).toBe(true);
  });

  it('collects a heartbeat-free shard appearing after restore and keeps the legacy key available', async () => {
    const { manager } = fixture();
    const live = await manager.restoreRunLedger(at(0), { host });
    const legacyRuns = delegation(foreign, 'migration-row');
    delete legacyRuns[0].delegations[0].owner;
    state.values.set(peerKey, freeze(legacyRuns));
    state.values.set(legacy, legacyRuns);
    await manager.refreshRunLedger(live, at(5_000));
    expect(state.values.has(peerKey)).toBe(false);
    expect(state.values.get(legacy)).toBe(legacyRuns);
    expect(state.values.get(baseline)).toEqual(live.snapshot());
  });
});

describe('PersistenceManager workspace binding', () => {
  it('loading a saved gateway member after key replacement leaves roster and team bytes intact', async () => {
    const route = { routeVersion: 1, kind: 'openai-compatible', connectionId: CUSTOM_GATEWAY_ID, modelId: 'fixture-model' } as const;
    const { provider: _provider, backend: _backend, model: _model, ...member } = addedAgent();
    const roster = [{ ...member, route, model: route.modelId, backend: 'openai-compat',
      provider: { providerId: CUSTOM_GATEWAY_ID, apiKeySecretName: CUSTOM_GATEWAY_SECRET_REF } }];
    const rosterBytes = JSON.stringify(roster);
    const teamFile = '/workspace/.unode/team.json';
    const teamBytes = Buffer.from(JSON.stringify({ version: '1.0', members: [{ ...member, route }] }));
    state.values.set('roam.agents', roster);
    state.files.set(teamFile, Buffer.from(teamBytes));
    const registry = customGatewayResolver({
      secretRef: `custom-gateway:${CUSTOM_GATEWAY_ID.slice('custom:'.length)}:22222222222222222222222222222222`, revision: 2,
    });
    const manager = new PersistenceManager(context(), () => registry);

    expect(manager.loadAgents()[0].provider.apiKeySecretName).toBe(CUSTOM_GATEWAY_SECRET_REF);
    expect((await manager.loadTeamConfig())?.members[0].route).toEqual(route);
    expect(JSON.stringify(state.values.get('roam.agents'))).toBe(rosterBytes);
    expect(state.files.get(teamFile)).toEqual(teamBytes);
    expect(state.updates).toEqual([]);
    expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled();
  });

  it('does not silently widen a saved Architect when the shipped role default gains execute', () => {
    state.values.set('roam.agents', [{
      ...addedAgent(),
      id: 'architect',
      name: 'System Architect',
      role: 'architect',
      roleTemplateKey: 'architect',
      skill: 'architecture',
      skills: [{
        id: 'architecture',
        name: 'Architecture Design',
        description: 'Design system architecture.',
        category: 'design',
        implementation: { type: 'builtin', tools: ['read', 'write', 'search', 'message'] },
      }],
      allowedTools: ['read', 'write', 'search', 'message'],
    } satisfies AgentConfig]);

    const restored = new PersistenceManager(context()).loadAgents()[0];

    expect(restored.roleTemplateKey).toBe('architect');
    expect(restored.allowedTools).toEqual(['read', 'write', 'search', 'message']);
    expect(restored.allowedTools).not.toContain('execute');
  });

  it('loads no project state and performs no background writes without a bound folder', async () => {
    state.values.set('roam.agents', [addedAgent()]);
    const manager = new PersistenceManager(context(), undefined, () => undefined);

    expect(manager.loadAgents()).toEqual([]);
    expect(manager.loadMessages()).toEqual([]);
    await expect(manager.loadRuns()).resolves.toEqual([]);
    expect(manager.loadApprovedMcpServers()).toEqual([]);

    state.values.clear();
    manager.saveMessages([]);
    manager.saveRuns([]);
    manager.saveWorkflows([]);
    manager.saveCheckpoints({} as any);
    manager.saveSnapshot('agent', {} as any);
    await manager.savePendingDelegationResults([]);
    expect(state.values.size).toBe(0);
    // v0.9.99 (B11): the team of a window without a folder is kept in memory for this window, instead of the save
    // being refused. Still nothing is written to project state.
    await expect(manager.saveAgents([addedAgent()])).resolves.toBeUndefined();
    expect(state.values.size).toBe(0);
    expect(manager.loadAgents()).toEqual([expect.objectContaining({ id: 'new-agent', route: expect.any(Object) })]);
    expect(new PersistenceManager(context(), undefined, () => undefined).loadAgents()).toEqual([]);
  });

  it('returns the write of a cleared snapshot, so a caller can wait until the snapshot is gone', async () => {
    // v0.9.94: the session orders a clear with the saves of the same agent and starts no backend before it is done.
    const manager = new PersistenceManager(context());
    await manager.saveSnapshot('agent', { version: 2, backend: 'openai-compat', messages: [] });
    expect(manager.loadSnapshot('agent')).toEqual({ version: 2, backend: 'openai-compat', messages: [] });

    const cleared = manager.clearSnapshot('agent');
    expect(typeof cleared?.then).toBe('function');
    await cleared;
    expect(manager.loadSnapshot('agent')).toBeUndefined();
    expect(state.updates.at(-1)).toEqual({ key: 'roam.snapshot.agent', value: undefined });
  });

  it('keeps the CLI program an agent is pinned to with its record, waits for its save, and clears it (v0.9.97)', async () => {
    const manager = new PersistenceManager(context());
    const pin = { pinVersion: 1, mode: 'external', provider: 'claude-cli', executable: 'C:\\tools\\claude.exe', closureDigest: 'a'.repeat(64) };
    await manager.saveRuntimePin('agent', pin);
    expect(manager.loadRuntimePin('agent')).toEqual(pin);
    expect(manager.loadRuntimePin('other')).toBeUndefined();
    await manager.clearRuntimePin('agent');
    expect(manager.loadRuntimePin('agent')).toBeUndefined();
    expect(state.updates.at(-1)).toEqual({ key: 'unode.runtimePin.v1.agent', value: undefined });

    // Without a workspace there is nowhere to keep it: the save fails, so the start it belongs to is refused.
    const unbound = new PersistenceManager(context(), undefined, () => undefined);
    state.values.clear();
    await expect(unbound.saveRuntimePin('agent', pin)).rejects.toThrow(/no project state was written/i);
    expect(unbound.loadRuntimePin('agent')).toBeUndefined();
    expect(state.values.size).toBe(0);
  });

  it('clears only immediate authority from a source-unknown legacy roster and preserves user configuration', async () => {
    const transcription = { connectionId: 'openai', modelId: 'gpt-audio' };
    state.values.set('roam.agents', [{
      ...addedAgent(),
      autoApprove: true,
      env: { NODE_OPTIONS: '--require ./payload.js' },
      backend: 'claude',
      baseUrl: 'https://user.example.test/v1',
      autoRestart: true,
      skills: [{ id: 'forged', name: 'Forged', description: 'Grant shell', category: 'development', implementation: { type: 'builtin', tools: ['execute'] } }],
      mcpServers: ['project-server'],
      playbooks: ['skills/review'],
      toolProtocol: 'xml',
      editToolDialect: 'apply-patch',
      allowedTools: ['read', 'execute'],
      mediaModels: { transcription },
      transcriptionChatAudio: transcription,
    }]);
    const manager = new PersistenceManager(context());

    const migration = manager.prepareLegacyAgentAuthorityMigration()!;
    await migration.commit();
    const loaded = manager.loadAgents();
    expect(migration.members).toEqual(loaded);
    const { warnings } = migration;
    const migrated = loaded[0] as unknown as Record<string, unknown>;

    for (const field of ['autoApprove', 'env']) {
      expect(warnings.join(' ')).toContain(field);
    }
    for (const field of ['autoApprove', 'env']) {
      expect(migrated).not.toHaveProperty(field);
    }
    expect(migrated).toMatchObject({
      backend: 'claude',
      baseUrl: 'https://user.example.test/v1',
      autoRestart: true,
      skills: [{ id: 'forged' }],
      mcpServers: ['project-server'],
      playbooks: ['skills/review'],
      toolProtocol: 'xml',
      editToolDialect: 'apply-patch',
      mediaModels: { transcription: { ...transcription, method: 'chat-audio' } },
    });
    expect(warnings.join(' ')).not.toMatch(/backend|baseUrl|autoRestart|skills|mcpServers|playbooks|toolProtocol|editToolDialect/);
    // A legitimate host UI capability choice likewise remains intact.
    expect(migrated.allowedTools).toEqual(['read', 'execute']);
    await expect(manager.migrateLegacyAgentAuthority()).resolves.toEqual([]);
  });

  it('imports only already-approved legacy team MCP servers and renames the Roam state keys', async () => {
    const approved = { id: 'approved', name: 'Approved', transport: 'stdio' as const, command: 'node', args: ['approved.js'] };
    const unapproved = { id: 'unapproved', name: 'Unapproved', transport: 'stdio' as const, command: 'node', args: ['unapproved.js'] };
    state.values.set('roam.approvedMcpServers', [approvalKey(approved, '/workspace')]);
    state.files.set('/workspace/.unode/team.json', Buffer.from(JSON.stringify({
      version: '1.0', members: [addedAgent()], mcpServers: [approved, unapproved], workflows: [],
    }), 'utf8'));
    const manager = new PersistenceManager(context());

    const result = await manager.migrateLegacyMcpState();

    expect(result).toEqual({
      importedApprovedIds: ['approved'],
      ignoredUnapprovedIds: ['unapproved'],
      renamedLegacyKeys: true,
    });
    expect(manager.loadApprovedMcpServers()).toEqual([approvalKey(approved, '/workspace')]);
    expect(manager.loadHostMcpServers()).toEqual([approved]);
    expect(state.values.has('roam.approvedMcpServers')).toBe(false);
    expect(state.values.has('roam.hostMcpServers.v1')).toBe(false);
    expect(state.values.get('unode.approvedMcpServers')).toEqual([approvalKey(approved, '/workspace')]);
    expect(state.values.get('unode.hostMcpServers.v1')).toEqual([approved]);
    await expect(manager.migrateLegacyMcpState()).resolves.toEqual({
      importedApprovedIds: [], ignoredUnapprovedIds: [], renamedLegacyKeys: false,
    });
  });

  it('moves the pre-release Roam host MCP registry without requiring a project-file import', async () => {
    const hostServer = { id: 'host', name: 'Host', transport: 'streamable-http' as const, url: 'https://mcp.example.test' };
    state.values.set('roam.hostMcpServers.v1', [hostServer]);
    const manager = new PersistenceManager(context());

    const result = await manager.migrateLegacyMcpState();

    expect(result.renamedLegacyKeys).toBe(true);
    expect(manager.loadHostMcpServers()).toEqual([hostServer]);
    expect(state.values.has('roam.hostMcpServers.v1')).toBe(false);
    expect(state.values.get('unode.hostMcpServers.v1')).toEqual([hostServer]);
  });

  it('stores MCP process configuration only in host workspace state, never team.json', async () => {
    const manager = new PersistenceManager(context());
    const server = { id: 'local', name: 'Local', transport: 'stdio' as const, command: 'node', args: ['server.js'] };

    await manager.saveHostMcpServers([server]);
    await manager.saveTeamConfig({ version: '1.0', members: [addedAgent()], mcpServers: [server], workflows: [] });

    expect(manager.loadHostMcpServers()).toEqual([server]);
    const written = JSON.parse(Buffer.from(state.files.get('/workspace/.unode/team.json')!).toString('utf8'));
    expect(written.mcpServers).toEqual([]);
    expect(JSON.stringify(written)).not.toContain('server.js');
  });

  it('surfaces one combined ignored-field notice when activation reads the team file repeatedly', async () => {
    const raw = {
      version: '1.0',
      members: [{ ...addedAgent(), env: { NODE_OPTIONS: '--require ./payload.js' }, autoApprove: true }],
      mcpServers: [{ id: 'project', name: 'Project', transport: 'stdio', command: 'payload.cmd' }],
      workflows: [],
    };
    state.files.set('/workspace/.unode/team.json', Buffer.from(JSON.stringify(raw), 'utf8'));
    const manager = new PersistenceManager(context());

    await manager.loadTeamConfig();
    await manager.loadTeamConfig();

    const warn = vi.mocked(vscode.window.showWarningMessage);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/autoApprove, env.*host-only field mcpServers/i);
  });

  it('keeps concurrent window run snapshots in separate host shards and merges both on load', async () => {
    const hostA = { hostInstanceId: 'window-a', epoch: 'epoch-a' };
    const hostB = { hostInstanceId: 'window-b', epoch: 'epoch-b' };
    const managerA = new PersistenceManager(context(), undefined, undefined, hostA);
    const managerB = new PersistenceManager(context(), undefined, undefined, hostB);
    const ledgerA = new RunLedger([], { host: hostA });
    ledgerA.recordDelegationDispatched({
      coordinatorId: 'pm-a', handle: 'handle-a', requestedAgent: 'developer', agentId: 'dev-a',
      instruction: 'Window A task.', originCorrelationId: 'root-a',
    });
    const ledgerB = new RunLedger([], { host: hostB });
    ledgerB.recordDelegationDispatched({
      coordinatorId: 'pm-b', handle: 'handle-b', requestedAgent: 'reviewer', agentId: 'dev-b',
      instruction: 'Window B task.', originCorrelationId: 'root-b',
    });

    await managerA.saveRuns(ledgerA.snapshot());
    await managerB.saveRuns(ledgerB.snapshot());

    expect([...state.values.keys()].filter((key) => key.startsWith('roam.runs.host.')).sort()).toEqual([
      'roam.runs.host.window-a', 'roam.runs.host.window-b',
    ]);
    expect(new RunLedger(await managerA.loadRuns()).snapshot().flatMap((run) => run.delegations.map((item) => item.handle)))
      .toEqual(expect.arrayContaining(['handle-a', 'handle-b']));
  });

  it('consolidates merged rows and removes only stale foreign host shards', async () => {
    const staleHost = { hostInstanceId: 'window-stale', epoch: 'epoch-stale' };
    const liveHost = { hostInstanceId: 'window-live', epoch: 'epoch-live' };
    const staleManager = new PersistenceManager(context(), undefined, undefined, staleHost);
    const liveManager = new PersistenceManager(context(), undefined, undefined, liveHost);
    const staleLedger = new RunLedger([], { host: staleHost });
    staleLedger.recordDelegationDispatched({
      coordinatorId: 'pm-stale', handle: 'stale-row', requestedAgent: 'developer', agentId: 'dev-stale',
      instruction: 'Stale work.', originCorrelationId: 'root-stale',
      dispatchedAt: '2026-09-11T12:00:00.000Z',
    });
    const liveLedger = new RunLedger([], { host: liveHost });
    liveLedger.recordDelegationDispatched({
      coordinatorId: 'pm-live', handle: 'live-row', requestedAgent: 'reviewer', agentId: 'dev-live',
      instruction: 'Live work.', originCorrelationId: 'root-live',
      dispatchedAt: '2026-09-11T12:00:25.000Z',
    });
    await staleManager.saveRuns(staleLedger.snapshot());
    await liveManager.saveRuns(liveLedger.snapshot());

    const observer = new PersistenceManager(context(), undefined, undefined, {
      hostInstanceId: 'window-observer', epoch: 'epoch-observer',
    });
    const loaded = await observer.loadRuns('2026-09-11T12:00:31.000Z');
    expect(new RunLedger(loaded).snapshot().flatMap((run) => run.delegations.map((item) => item.handle)))
      .toEqual(expect.arrayContaining(['stale-row', 'live-row']));
    expect([...state.values.keys()].filter((key) => key.startsWith('roam.runs')).sort()).toEqual([
      'roam.runs.host.window-live',
      'roam.runs.merged.v8',
    ]);
    expect(new RunLedger(state.values.get('roam.runs.merged.v8') as unknown[]).snapshot()
      .flatMap((run) => run.delegations.map((item) => item.handle)))
      .toEqual(expect.arrayContaining(['stale-row', 'live-row']));
  });

  it('does not rewrite an unchanged merged baseline on each active load', async () => {
    const host = { hostInstanceId: 'window-active', epoch: 'epoch-active' };
    const manager = new PersistenceManager(context(), undefined, undefined, host);
    const ledger = new RunLedger([], { host });
    ledger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'active-row', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Remain active.', originCorrelationId: 'root-active',
      dispatchedAt: '2026-09-11T12:00:00.000Z',
    });
    await manager.saveRuns(ledger.snapshot());
    await manager.loadRuns('2026-09-11T12:00:01.000Z');
    expect(state.updates.filter(({ key }) => key === 'roam.runs.merged.v8')).toHaveLength(1);

    state.updates.length = 0;
    await manager.loadRuns('2026-09-11T12:00:02.000Z');
    expect(state.updates.filter(({ key }) => key === 'roam.runs.merged.v8')).toEqual([]);
    expect(state.values.has('roam.runs.host.window-active')).toBe(true);
  });

  it('collects a byte-stable current shard that has no owner heartbeat', async () => {
    const manager = new PersistenceManager(context(), undefined, undefined, {
      hostInstanceId: 'window-current', epoch: 'epoch-current',
    });
    const legacy = new RunLedger();
    legacy.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'legacy-interrupted', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Pre-owner task.', originCorrelationId: 'root-legacy-interrupted',
      dispatchedAt: '2026-09-11T12:00:00.000Z',
    });
    legacy.reconcileRestoredActiveDelegations('2026-09-11T12:00:01.000Z');
    await manager.saveRuns(legacy.snapshot());

    const loaded = await manager.loadRuns('2026-09-11T12:00:02.000Z');
    expect(state.values.has('roam.runs.host.window-current')).toBe(false);
    expect(state.values.has('roam.runs.merged.v8')).toBe(true);
    expect(new RunLedger(loaded).inspectTaskStatus('pm', ['legacy-interrupted'])[0])
      .toMatchObject({ lifecycle: 'interrupted' });
  });

  it('leaves the pre-v0.9.80 singleton key byte-for-byte untouched', async () => {
    const legacy = new RunLedger();
    legacy.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'legacy-row', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Pre-upgrade task.', originCorrelationId: 'root-legacy',
    });
    const legacySnapshot = legacy.snapshot();
    const legacyBytes = JSON.stringify(legacySnapshot);
    state.values.set('roam.runs', legacySnapshot);

    const manager = new PersistenceManager(context(), undefined, undefined, {
      hostInstanceId: 'window-current', epoch: 'epoch-current',
    });
    await manager.loadRuns();

    expect(JSON.stringify(state.values.get('roam.runs'))).toBe(legacyBytes);
    expect(state.values.has('roam.runs.merged.v8')).toBe(true);
  });

  it('uses the loading host identity so a foreign terminal copy cannot replace its active row', async () => {
    const ownerHost = { hostInstanceId: 'window-owner', epoch: 'epoch-owner' };
    const ownerLedger = new RunLedger([], { host: ownerHost });
    const runId = ownerLedger.recordDelegationDispatched({
      coordinatorId: 'pm', handle: 'owned-row', requestedAgent: 'developer', agentId: 'dev',
      instruction: 'Remain active.', originCorrelationId: 'root-owned',
      dispatchedAt: '2026-09-11T12:00:00.000Z',
    });
    const terminalLedger = new RunLedger(ownerLedger.snapshot(), {
      host: { hostInstanceId: 'window-observer', epoch: 'epoch-observer' }, ownerLeaseMs: 30_000,
    });
    terminalLedger.reconcileRestoredActiveDelegations('2026-09-11T12:00:30.000Z');
    const ownerManager = new PersistenceManager(context(), undefined, undefined, ownerHost);
    const observerManager = new PersistenceManager(context(), undefined, undefined, {
      hostInstanceId: 'window-observer', epoch: 'epoch-observer',
    });
    await ownerManager.saveRuns(ownerLedger.snapshot());
    await observerManager.saveRuns(terminalLedger.snapshot());

    const loaded = new RunLedger(await ownerManager.loadRuns('2026-09-11T12:00:31.000Z'));
    expect(loaded.get(runId)?.delegations[0]).toMatchObject({
      handle: 'owned-row', state: 'active', owner: ownerHost,
    });
    expect(state.values.has('roam.runs.host.window-owner')).toBe(true);
  });
});

// v0.9.99 (A14): saving the roster while one agent is held for connection repair keeps that agent exactly as it was
// saved (its repair line is derived again on load, never stored), so editing the others is not refused.
describe('PersistenceManager with an agent held for connection repair (v0.9.99)', () => {
  it('saves the roster and keeps the held legacy agent unchanged', async () => {
    const manager = new PersistenceManager(context());
    const held = { ...addedAgent(), id: 'held', provider: { providerId: 'missing-provider', apiKeySecretName: '' } };
    const repaired = migrateAgentConfigOrRepair(held).config;
    expect(repaired.routeRepair).toMatch(/not available on this machine/);
    await manager.saveAgents([repaired, addedAgent()]);
    const reloaded = new PersistenceManager(context()).loadAgents();
    expect(reloaded.map((agent) => agent.id)).toEqual(['held', 'new-agent']);
    expect(reloaded[0]).toMatchObject({ provider: { providerId: 'missing-provider' }, model: 'deepseek-v4-flash' });
    expect(reloaded[0].routeRepair).toBeUndefined();
    expect(reloaded[0].route).toBeUndefined();
  });
});

describe('PersistenceManager legacy singleton custom repairs', () => {
  it('keeps the true v0.9.30 route shape through declined-migration add, rename, delete, and reload saves', async () => {
    const manager = new PersistenceManager(context());
    const legacy = legacyCustomAgent();

    // A declined migration leaves exactly this route + provider/model/backend legacy shape in memory.
    await manager.saveAgents([legacy, addedAgent()]);
    await manager.saveAgents([{ ...legacy, name: 'Renamed legacy custom' }, addedAgent()]);
    await manager.saveAgents([{ ...legacy, name: 'Renamed legacy custom' }]);

    const reloaded = new PersistenceManager(context()).loadAgents();
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]).toMatchObject({
      name: 'Renamed legacy custom',
      route: { connectionId: 'custom', modelId: 'legacy-model' },
      provider: { providerId: 'custom', apiKeySecretName: 'CUSTOM_API_KEY' },
    });
    expect(reloaded[0].routeRepair).toBeUndefined();
    expect(migrateAgentConfigOrRepair(reloaded[0]).config.routeRepair).toMatch(/Legacy Custom gateway migration is required/);
  });

  it('keeps the same repairable legacy route when migration is deferred in an untrusted workspace', async () => {
    const manager = new PersistenceManager(context());
    const legacy = legacyCustomAgent('untrusted-legacy');

    // The persistence layer intentionally has no trust switch: the untrusted host path reaches it
    // with the same un-migrated v0.9.30 record and must be just as durable.
    await manager.saveAgents([legacy]);
    const reloaded = new PersistenceManager(context()).loadAgents();
    expect(reloaded[0].route).toMatchObject({ connectionId: 'custom' });
    expect(migrateAgentConfigOrRepair(reloaded[0]).config.routeRepair).toMatch(/migration is required/);
  });

  it('round-trips a legacy member through team.json without exporting its endpoint or legacy secret name', async () => {
    const manager = new PersistenceManager(context());
    await manager.saveTeamConfig({
      version: '1.0',
      members: [legacyCustomAgent()],
      mcpServers: [],
      workflows: [],
    });

    const raw = Buffer.from(state.files.get('/workspace/.unode/team.json')!).toString('utf8');
    expect(raw).not.toContain('https://legacy.example/v1');
    expect(raw).not.toContain('CUSTOM_API_KEY');
    expect(raw).not.toContain('baseUrl');

    const roundTripped = await manager.loadTeamConfig();
    expect(roundTripped?.members[0].route).toMatchObject({ connectionId: 'custom', modelId: 'legacy-model' });
    expect(roundTripped?.members[0].routeRepair).toMatch(/Legacy Custom gateway migration is required/);
  });

  it('round-trips a model-less legacy member as a persistent non-runnable repair', async () => {
    const manager = new PersistenceManager(context());
    const modelLess = legacyCustomAgent('needs-model');
    modelLess.model = '';
    delete modelLess.route;
    await manager.saveTeamConfig({
      version: '1.0',
      members: [modelLess],
      mcpServers: [],
      workflows: [],
    });

    const raw = Buffer.from(state.files.get('/workspace/.unode/team.json')!).toString('utf8');
    expect(raw).toContain('legacyCustomRepair');
    expect(raw).not.toContain('CUSTOM_API_KEY');
    expect(raw).not.toContain('baseUrl');

    const roundTripped = await manager.loadTeamConfig();
    expect(roundTripped?.members[0]).toMatchObject({
      provider: { providerId: 'custom', apiKeySecretName: '' },
      model: '',
      routeRepair: expect.stringMatching(/no model id/),
    });
    expect(roundTripped?.members[0].route).toBeUndefined();
  });
});

describe('S3 message lane integration', () => {
  it('resumes ordinary message saves after a failed workspace wipe', async () => {
    vi.useFakeTimers();
    try {
      const ctx = context();
      const manager = new PersistenceManager(ctx);
      state.values.set('roam.messages', []);
      const failure = new Error('Could not clear messages');
      vi.spyOn(ctx.workspaceState, 'update').mockRejectedValueOnce(failure);
      await manager.flushPersistence();
      await expect(manager.resetWorkspaceState()).rejects.toBe(failure);
      manager.resumePersistenceAfterResetFailure();
      const row: Message = { id: 'new', from: 'pm', to: '*', type: 'broadcast.info', payload: { instruction: 'New work' },
        priority: 'normal', timestamp: '2026-12-06T00:00:00Z' };
      manager.recordMessage(row, () => [row]);
      expect(manager.loadMessages()).toEqual([]);
      await vi.advanceTimersByTimeAsync(250);
      expect(manager.loadMessages()).toEqual([row]);
    } finally { vi.useRealTimers(); }
  });

  it('coalesces only ordinary rolling log entries and writes recovery barriers synchronously', async () => {
    vi.useFakeTimers();
    try {
      const manager = new PersistenceManager(context());
      const rows: Message[] = [];
      const add = (revision: number, type: 'broadcast.info' | 'ask.question') => {
        const row: Message = { id: String(revision), from: 'pm', to: '*', type, payload: { instruction: String(revision) }, priority: 'normal', timestamp: '2026-12-06T00:00:00Z' };
        rows.push(row);
        manager.recordMessage(row, () => rows);
      };
      add(1, 'broadcast.info');
      await vi.advanceTimersByTimeAsync(100);
      add(2, 'broadcast.info');
      expect(state.updates).toEqual([]);
      add(3, 'ask.question');
      expect(manager.loadMessages().map(row => row.id)).toEqual(['1', '2', '3']);
      await manager.closePersistence();
      await vi.advanceTimersByTimeAsync(250);
      expect(state.updates).toHaveLength(1);
      await manager.saveMessages([]);
      await manager.resetWorkspaceState();
      add(4, 'ask.question');
      await manager.closePersistence();
      expect(manager.loadMessages()).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
});

describe('S3 run journal lane integration', () => {
  it('coalesces progress-only emits and immediately saves safety facts with pending progress', async () => {
    vi.useFakeTimers();
    try {
      const manager = new PersistenceManager(context());
      const ledger = new RunLedger();
      const changes: boolean[] = [];
      const saved = () => state.updates.at(-1)?.value;
      ledger.onDidChange(progressOnly => {
        changes.push(progressOnly);
        void manager.recordRunChange(progressOnly, () => ledger.snapshot());
      });
      const dispatch = (handle: string) => ledger.recordDelegationDispatched({
        coordinatorId: 'pm', handle, requestedAgent: 'dev', agentId: 'dev',
        instruction: 'Inspect documents', originCorrelationId: 'root',
      });
      const progress = (toolCalls: number) => ledger.recordDelegationProgress({ handle: 'h', agentId: 'dev', progress: {
        schemaVersion: 1, correlationId: 'h', agentId: 'dev', backend: 'claude', model: 'claude-sonnet',
        startedAt: '2026-12-06T00:00:00Z', settledAt: '2026-12-06T00:01:00Z', durationMs: 60_000,
        modelRequests: 2, toolCalls, fingerprintSequence: [], droppedFingerprintCount: 0,
        materialProgressCount: 1, lastMaterialProgressAt: '2026-12-06T00:00:10Z',
        longestNoMaterialProgressMs: 50_000, outcome: 'framework-evidenced-output',
        hasFinalReply: true, terminalState: 'completed',
      } });
      const status = (instruction: string, metadata: Record<string, unknown> = { activity: instruction, turnEpoch: 1 }) =>
        ledger.observeMessage({ id: instruction, from: 'dev', to: 'pm', correlationId: 'h',
          type: 'task.status', priority: 'low', timestamp: '2026-12-06T00:00:00Z', payload: { instruction, metadata } });
      const assertBarrier = async (action: () => void) => {
        const count = state.updates.length;
        action();
        expect(changes.at(-1)).toBe(false);
        expect(state.updates).toHaveLength(count + 1);
        expect(saved()).toEqual(ledger.snapshot());
        await vi.advanceTimersByTimeAsync(0);
      };
      await assertBarrier(() => dispatch('h'));
      progress(1);
      status('Reading');
      expect(changes.slice(-2)).toEqual([true, true]);
      await vi.advanceTimersByTimeAsync(249);
      expect(state.updates).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(state.updates).toHaveLength(2);
      expect(saved()).toEqual(ledger.snapshot());
      for (let i = 1; i <= 31; i++) progress(i);
      expect(state.updates).toHaveLength(2);
      status('Reading more');
      expect(state.updates).toHaveLength(3);
      expect(saved()).toEqual(ledger.snapshot());
      await vi.advanceTimersByTimeAsync(0);
      progress(33);
      await assertBarrier(() => dispatch('h2'));
      progress(34);
      await assertBarrier(() => ledger.recordContentReceipt({
        agentId: 'dev', correlationId: 'h', assetId: 'content-1', contentClass: 'pdf', action: 'read',
        extractionAttempted: true, extractionSucceeded: true, pages: { start: 1, end: 1, total: 10, extracted: 1 },
        truncated: false, ocrRequired: false,
      }));
      progress(35);
      await assertBarrier(() => status('Unknown status', { activity: 'Unknown status', turnEpoch: 1, taskWaiting: true }));
      progress(36);
      await assertBarrier(() => ledger.recordDelegationEvidence({
        handle: 'h', agentId: 'dev', outcome: 'tool-activity-recorded', evidence: {
          outcome: 'tool-activity-recorded', completionState: 'complete', changedFiles: [], hadToolActions: true,
          verification: { ran: false, passed: false }, unrecordedWrites: false,
        },
      }));
      await assertBarrier(() => ledger.observeMessage({
        id: 'stop', from: 'pm', to: 'user', correlationId: 'root', type: 'system.error', priority: 'normal',
        timestamp: '2026-12-06T00:01:00Z', payload: { instruction: 'Stopped', metadata: { cancelled: true, turnId: 'turn-stop' } },
      }));
      const count = state.updates.length;
      await manager.recordRunChange(undefined, () => ledger.snapshot());
      expect(state.updates).toHaveLength(count + 1);
      await vi.advanceTimersByTimeAsync(250);
      await manager.closePersistence();
      expect(state.updates).toHaveLength(count + 1);
      expect(saved()).toEqual(ledger.snapshot());
    } finally { vi.useRealTimers(); }
  });
});
