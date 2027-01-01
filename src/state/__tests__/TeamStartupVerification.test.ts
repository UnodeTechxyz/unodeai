import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

const state = vi.hoisted(() => ({ files: new Map<string, Uint8Array>(), values: new Map<string, unknown>() }));
vi.mock('vscode', () => ({
  Uri: { file: (fsPath: string) => ({ fsPath, scheme: 'file' }), joinPath: (base: { fsPath: string }, ...parts: string[]) => ({ fsPath: [base.fsPath, ...parts].join('/') }) },
  workspace: {
    isTrusted: true,
    workspaceFolders: [{ uri: { fsPath: '/workspace' } }],
    fs: {
      readFile: vi.fn(async (uri: { fsPath: string }) => {
        const bytes = state.files.get(uri.fsPath);
        if (!bytes) throw Object.assign(new Error('missing'), { code: 'FileNotFound' });
        return bytes;
      }),
      createDirectory: vi.fn(async () => {}),
      writeFile: vi.fn(async (uri: { fsPath: string }, bytes: Uint8Array) => { state.files.set(uri.fsPath, bytes); }),
    },
  },
  window: { showWarningMessage: vi.fn() },
}));

import * as vscode from 'vscode';
import { PersistenceManager, serializeVersionedTeamFile } from '../PersistenceManager';
import { completionVerificationFields, TeamVerificationConfigurationError } from '../TeamFileSchema';
import { AgentConfigBuilder } from '../../roles/RoleConfig';
import type { AgentConfig, MCPServerConfig } from '../../types';
import { withoutIntegrationGrant } from '../../mcp/IntegrationRemoval';
import { PersistentLegacyCustomMigrationDeclines } from '../../connections/PersistentLegacyCustomMigrationDeclines';
import {
  applyLegacyCustomGatewayMigration, isLegacySingletonCustomAgent, planLegacyCustomGatewayMigration,
  LEGACY_CUSTOM_PROVIDER_ID,
} from '../../connections/LegacyCustomGatewayMigration';
import { legacyMigrationRosterSignature } from '../../connections/LegacyMigrationRosterSignature';
import { AgentRosterEdits } from '../../host/AgentRosterEdits';
import { migrateLegacyCommandTools, legacyCommandMigrationNotice } from '../../host/LegacyCommandTools';
import { hasUnavailableConnectionRepair } from '../../routes/RouteMigration';
import { applySavedPermissions, seedPortableTeamMembers, narrowImportedTeamMember } from '../TeamRosterRestore';

const TEAM = '/workspace/.unode/team.json';
const JOURNAL = 'unode.migration.legacyCustomGateway.v1';
const integration: MCPServerConfig = { id: 'mcp', name: 'Example', transport: 'stdio', command: process.execPath };
const context = () => ({ workspaceState: {
  get: (key: string, fallback: unknown) => state.values.has(key) ? state.values.get(key) : fallback,
  update: async (key: string, value: unknown) => {
    if (value === undefined) state.values.delete(key);
    else state.values.set(key, JSON.parse(JSON.stringify(value)));
  }, keys: () => [...state.values.keys()],
} }) as any;

/** Run the actual extension functions against the real persistence class, following cliRuntimeWiring.test.ts.
 * Only unrelated host services are stand-ins. This is a restore-path test, not a full VS Code activation test. */
function startupFunctions(persistence: PersistenceManager) {
  const source = ts.createSourceFile('extension.ts', readFileSync(resolve('src/extension.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
  const wanted = [
    'restoreRoster', 'migrateLegacySingletonCustomGateways', 'removeManagedIntegration', 'finishManagedIntegrationRemoval', 'saveManagedIntegration',
    'readLegacyCustomGatewayMigrationState', 'readLegacyCustomGatewayTerminalRepairs',
    'isJournaledLegacyMigrationSplit', 'legacyAgentIdsAreCoveredByJournal',
  ];
  const bodies = source.statements.filter((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node)
    && !!node.name && wanted.includes(node.name.text));
  expect(bodies.map((node) => node.name!.text).sort()).toEqual([...wanted].sort());
  const host = {
    migrateLegacyCommandTools, legacyCommandMigrationNotice, applySavedPermissions, seedPortableTeamMembers, narrowImportedTeamMember,
    portableTeamScope: (source?: { toolLimits?: ReadonlyMap<string, readonly string[]> }) => ({ limits: source?.toolLimits, workspaceRoot: process.cwd(), trusted: true }),
    portableTeamRow: (source: { document?: { members: AgentConfig[] } }, id: string) => source.document?.members.find(member => member.id === id),
    persistence, vscode, completionVerificationFields, teamCompactionOverrides: undefined, mcpRegistry: new Map(),
    firstWorkspaceRoot: () => '/workspace', rootWorkspaceState: context().workspaceState,
    PersistentLegacyCustomMigrationDeclines,
    hydratedLegacyTeamAgents: vi.fn(() => { throw new Error('invalid file must not reach migration'); }),
    effectiveConnectionRegistry: {},
    migrateAgentConfigOrRepair: (config: unknown) => ({ config, changed: false }),
    hasUnavailableConnectionRepair,
    migratePromptTemplateSource: () => false,
    rosterPersistence: 'loading' as 'loading' | 'interrupted',
    sessionManager: { create: vi.fn(), getAll: (): Array<{ config: AgentConfig }> => [] },
    outputChannel: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
    showResultNotice: vi.fn(), teamViewProvider: { refresh: vi.fn() }, registerReferencedMcpServers: vi.fn(),
    agentMcpGrants: (agent: AgentConfig) => (agent.mcpServers ?? []).map((serverId) => ({ serverId })),
    skillResolver: { resolveMcpServerRefs: () => [] }, withoutIntegrationGrant,
    cancelPendingMcpMount: vi.fn(), mcpHub: { unregister: vi.fn() },
    approvalKey: () => undefined, approvedMcp: new Set<string>(), mcpMountDetails: new Map(),
    removingIntegrations: new Set<string>(), mountedIntegrationFingerprints: new Map(), discardIntegrationTest: vi.fn(),
    AgentBuilderPanel: { refreshCurrent: vi.fn() }, MarketplacePanel: { refreshCurrent: vi.fn() },
    settingsPanelRefresh: vi.fn(), chatViewProvider: { refresh: vi.fn() },
    isLegacySingletonCustomAgent, applyLegacyCustomGatewayMigration, legacyMigrationRosterSignature,
    legacyCustomGatewayMigrationNotice: () => 'Legacy gateway updated on this computer.',
    LEGACY_CUSTOM_PROVIDER_ID, LEGACY_CUSTOM_GATEWAY_MIGRATION_KEY: JOURNAL,
    LEGACY_CUSTOM_GATEWAY_TERMINAL_REPAIRS_KEY: 'unode.migration.legacyCustomGateway.terminalRepairs.v1',
    loadCustomGatewayRegistryOrFallback: vi.fn(async (): Promise<{ profiles: unknown[] }> => ({ profiles: [] })),
    reloadEffectiveConnectionRegistry: vi.fn(),
    resolveDefaultProvider: vi.fn((_explicitOnly: boolean): string | undefined => undefined),
  };
  const js = ts.transpileModule(bodies.map((node) => node.getText(source)).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  Object.assign(host, { agentRosterEdits: new AgentRosterEdits({
    members: () => host.sessionManager.getAll().map(session => session.config), revision: () => 0,
    currentWorkspace: () => true, persist: members => persistence.saveAgents(members),
  }) });
  return { host, functions: new Function('host', `with (host) { ${js}; return { ${wanted.join(', ')} }; }`)(host) as {
    restoreRoster(): Promise<boolean>;
    migrateLegacySingletonCustomGateways(): Promise<void>;
    removeManagedIntegration(id: string): Promise<{ ok: boolean; message: string }>;
    saveManagedIntegration(original: MCPServerConfig | undefined, next: MCPServerConfig | undefined): Promise<void>;
  } };
}

beforeEach(() => { state.files.clear(); state.values.clear(); vi.clearAllMocks(); });

it('keeps the stored roster when shutdown interrupts startup before session creation', async () => {
  const manager = new PersistenceManager(context());
  const saved = new AgentConfigBuilder().fromTemplate('senior-dev').setId('saved').build();
  await manager.saveAgents([{ ...saved, autoApprove: true }]);
  const before = state.values.get('roam.agents');
  const { host, functions } = startupFunctions(manager);
  host.rosterPersistence = 'interrupted';
  await expect(functions.restoreRoster()).resolves.toBe(false);
  expect(host.sessionManager.create).not.toHaveBeenCalled();
  expect(state.values.get('roam.agents')).toStrictEqual(before);
});

describe('T1a I1: invalid policy cannot abort the live startup restore path', () => {
  it('seeds once, then restores local edits, deletions, additions and order independently of later file rows', async () => {
    const manager = new PersistenceManager(context());
    const first = new AgentConfigBuilder().fromTemplate('senior-dev').setId('first').build();
    const removed = { ...first, id: 'removed' };
    state.files.set(TEAM, Buffer.from(JSON.stringify({ members: [first, removed], workflows: [], mcpServers: [] })));
    await expect(startupFunctions(manager).functions.restoreRoster()).resolves.toBe(true);
    const [seeded] = manager.loadAgents();
    expect(seeded.importedTeamMember?.generation).toBeTruthy();
    const added = { ...first, id: 'added', name: 'Local addition' };
    await manager.saveAgents([added, { ...seeded, name: 'Renamed locally' }]);
    const incoming = Buffer.from(JSON.stringify({ members: [removed, { ...first, id: 'incoming' }, first], workflows: [], mcpServers: [] }));
    state.files.set(TEAM, incoming);
    const restart = startupFunctions(manager);
    await expect(restart.functions.restoreRoster()).resolves.toBe(true);
    expect(restart.host.sessionManager.create.mock.calls.map(([member]) => [member.id, member.name]))
      .toEqual([['added', 'Local addition'], ['first', 'Renamed locally']]);
    expect(state.files.get(TEAM)).toEqual(incoming);
    await manager.saveAgents([]);
    const empty = startupFunctions(manager);
    await expect(empty.functions.restoreRoster()).resolves.toBe(true);
    expect(empty.host.sessionManager.create).not.toHaveBeenCalled();
  });

  it('does not bind a saved 1.0.2 agent to a new portable tool ceiling', async () => {
    const manager = new PersistenceManager(context());
    const saved: AgentConfig = { ...new AgentConfigBuilder().fromTemplate('senior-dev').setId('existing').build(),
      executePreference: 'allow', allowedTools: ['read', 'execute'] };
    await manager.saveAgents([saved]);
    state.files.set(TEAM, Buffer.from(JSON.stringify({ members: [{ ...saved, allowedTools: [], executePreference: 'deny' }], workflows: [], mcpServers: [] })));
    const restart = startupFunctions(manager);
    await expect(restart.functions.restoreRoster()).resolves.toBe(true);
    const [effective] = restart.host.sessionManager.create.mock.calls[0];
    expect(effective).toMatchObject({ allowedTools: ['read', 'execute'], executePreference: 'allow' });
    expect(effective.importedTeamMember).toBeUndefined();
  });

  it('restores every saved permission of the team after an unrelated edit of the imported team file', async () => {
    const extensionContext = context();
    extensionContext.globalState = extensionContext.workspaceState;
    const manager = new PersistenceManager(extensionContext);
    const source = new AgentConfigBuilder().fromTemplate('senior-dev').setId('foreign-developer').build();
    state.files.set(TEAM, Buffer.from(JSON.stringify({ members: [source], workflows: [], mcpServers: [] })));
    const read = await manager.loadTeamConfigForStartup();
    if (read.kind !== 'ready' || !read.document || !read.imported) throw new Error('Expected an imported roster');
    const [initial] = seedPortableTeamMembers(read.document.members, { workspaceRoot: process.cwd(), trusted: true, limits: read.toolLimits });
    const reviewed: AgentConfig = { ...initial, skills: [], allowedTools: ['read', 'write', 'execute'], executePreference: 'allow',
      importedTeamMember: { ...initial.importedTeamMember!, commandsReviewed: true, reviewedTools: ['write'], savedPermissionsApplied: undefined } };
    await manager.saveAgents([reviewed]);
    await manager.saveSmartCompactionProfiles({ balanced: { windowPercent: 60 } });
    const written = state.files.get(TEAM);
    const restarted = new PersistenceManager(extensionContext);
    const { host, functions } = startupFunctions(restarted);
    await expect(functions.restoreRoster()).resolves.toBe(true);
    expect(host.sessionManager.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: source.id, allowedTools: ['read', 'search', 'message', 'write', 'execute'], executePreference: 'allow',
    }), { restoring: true });
    expect(state.files.get(TEAM)).toEqual(written);
  });

  it.each(['same', 'wider', 'narrower'] as const)('gives a team loaded by 1.0.10 its permissions back once (file now: %s)', async file => {
    const extensionContext = context();
    extensionContext.globalState = extensionContext.workspaceState;
    const manager = new PersistenceManager(extensionContext);
    const source = new AgentConfigBuilder().fromTemplate('senior-dev').setId('loaded-developer').build();
    const write = (allowedTools: string[]) => state.files.set(TEAM, Buffer.from(JSON.stringify({ members: [{ ...source, allowedTools }], workflows: [], mcpServers: [] })));
    write(['read', 'write']);
    const read = await manager.loadTeamConfigForStartup();
    if (read.kind !== 'ready' || !read.document) throw new Error('Expected a roster');
    const [seeded] = seedPortableTeamMembers(read.document.members, { workspaceRoot: process.cwd(), trusted: true, limits: read.toolLimits });
    const { savedPermissionsApplied: _marker, ...binding } = seeded.importedTeamMember!;
    await manager.saveAgents([{ ...seeded, importedTeamMember: { ...binding, requestedTools: ['write'] } as AgentConfig['importedTeamMember'] }]);
    expect(manager.loadAgents()[0].allowedTools).toEqual(['read']);
    if (file !== 'same') write(file === 'wider' ? ['read', 'write', 'execute'] : ['read']);
    const expected = file === 'narrower' ? ['read'] : ['read', 'write'];
    const first = startupFunctions(new PersistenceManager(extensionContext));
    await expect(first.functions.restoreRoster()).resolves.toBe(true);
    expect(first.host.sessionManager.create.mock.calls[0][0].allowedTools).toEqual(expected);
    const [stored] = manager.loadAgents();
    expect(stored).toMatchObject({ allowedTools: expected, importedTeamMember: { savedPermissionsApplied: true } });
    // Switched off by the person after that: the next start leaves it off.
    await manager.saveAgents([{ ...stored, allowedTools: ['read'] }]);
    const next = startupFunctions(new PersistenceManager(extensionContext));
    await expect(next.functions.restoreRoster()).resolves.toBe(true);
    expect(next.host.sessionManager.create.mock.calls[0][0].allowedTools).toEqual(['read']);
  });

  it.each(['named', 'silent'] as const)('a file that begins to name more tools adds nothing to a team loaded by 1.0.10 from a %s file', async kind => {
    const manager = new PersistenceManager(context());
    // Every built-in role includes Write files, so a silent file adds nothing only for a role of the person's own.
    const { roleTemplateKey: _role, allowedTools: _tools, ...silent } = { ...new AgentConfigBuilder().fromTemplate('reviewer').setId('loaded-reviewer').build(), role: 'archivist' };
    const write = (member: object) => state.files.set(TEAM, Buffer.from(JSON.stringify({ members: [member], workflows: [], mcpServers: [] })));
    write(kind === 'named' ? { ...silent, allowedTools: ['read'] } : silent);
    const read = await manager.loadTeamConfigForStartup();
    if (read.kind !== 'ready' || !read.document) throw new Error('Expected a roster');
    const [seeded] = seedPortableTeamMembers(read.document.members, { workspaceRoot: process.cwd(), trusted: true, limits: read.toolLimits });
    await manager.saveAgents([{ ...seeded, importedTeamMember: { ...seeded.importedTeamMember!, savedPermissionsApplied: undefined } }]);
    write({ ...silent, allowedTools: ['read', 'search', 'message', 'write', 'execute', 'delegate'] });
    const { host, functions } = startupFunctions(manager);
    await expect(functions.restoreRoster()).resolves.toBe(true);
    expect(host.sessionManager.create.mock.calls[0][0].allowedTools).toEqual(seeded.allowedTools);
  });

  it.each([true, false])('loads the foreign Reviewer’s saved permissions with workspace trust %s, without rewriting the file', async trusted => {
    const manager = new PersistenceManager(context());
    const reviewer = new AgentConfigBuilder().fromTemplate('business-analyst').setName('Reviewer').setId('foreign-reviewer').build();
    const foreignReviewer = { ...reviewer, executePreference: undefined, allowedTools: ['read', 'execute'] };
    const original = Buffer.from(JSON.stringify({ members: [foreignReviewer], mcpServers: [], workflows: [] }));
    state.files.set(TEAM, original);
    const { host, functions } = startupFunctions(manager);
    const scope = host.portableTeamScope;
    host.portableTeamScope = source => ({ ...scope(source), trusted });
    await expect(functions.restoreRoster()).resolves.toBe(true);
    expect(host.sessionManager.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: reviewer.id, allowedTools: ['read', 'execute'], executePreference: 'allow',
      importedTeamMember: expect.objectContaining({ source: expect.any(String), commandsAvailable: true, savedPermissionsApplied: true }),
    }), { restoring: true });
    expect(state.files.get(TEAM)).toEqual(original);
    expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled();
  });
  it('startup roster restoration does not offer a newly-added member instructions action', async () => {
    const manager = new PersistenceManager(context()); const agent = new AgentConfigBuilder().fromTemplate('senior-dev').setId('restored-member').build(); await manager.saveAgents([agent]);
    const { host, functions } = startupFunctions(manager); const action = vi.fn(); Object.assign(host, { showMemberAddedNotice: action });
    expect(await functions.restoreRoster()).toBe(true);
    expect(host.sessionManager.create).toHaveBeenCalledWith(expect.objectContaining({ id: agent.id }), { restoring: true });
    expect(action).not.toHaveBeenCalled();
    expect(host.showResultNotice.mock.calls.flat().some(value => typeof value === 'string' && value.includes("'s instructions"))).toBe(false);
  });
  it.each([true, false])('startup combines a saved roster with team-file subagents Off=%s without widening it', async (fileOff) => {
    const manager = new PersistenceManager(context());
    const saved = new AgentConfigBuilder().fromTemplate('senior-dev').setId('saved').build();
    const agent = { ...saved, backend: 'claude' as const };
    if (!fileOff) agent.disableNativeSubagents = true;
    await manager.saveAgents([agent]);
    expect(manager.loadAgents()[0].disableNativeSubagents).toBe(fileOff ? undefined : true);
    const original = Buffer.from(JSON.stringify({ members: [{ ...agent, disableNativeSubagents: fileOff }], mcpServers: [], workflows: [] }));
    state.files.set(TEAM, original);
    const loaded = await manager.loadTeamConfigForStartup();
    expect(loaded).toMatchObject({ kind: 'ready', document: { members: [expect.objectContaining({ id: agent.id })] } });
    expect(loaded.kind === 'ready' ? loaded.document?.members[0].disableNativeSubagents : undefined).toBe(fileOff ? true : undefined);
    const { host, functions } = startupFunctions(manager);
    await expect(functions.restoreRoster()).resolves.toBe(true);
    expect(host.sessionManager.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: agent.id, disableNativeSubagents: true }), { restoring: true });
    expect(state.files.get(TEAM)).toEqual(original);
    expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled();
  });
  it('strict verification reads distinguish genuine absence from malformed or unreadable team files', async () => {
    const manager = new PersistenceManager(context());
    await expect(manager.loadTeamConfig({ strict: true })).resolves.toBeUndefined();
    state.files.set(TEAM, Buffer.from('{malformed'));
    await expect(manager.loadTeamConfig({ strict: true })).rejects.toBeInstanceOf(SyntaxError);
    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    // The startup/best-effort reader retains its existing recovery behavior.
    await expect(manager.loadTeamConfig()).resolves.toBeUndefined();
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('ignored'));
    vi.mocked(vscode.window.showWarningMessage).mockClear();
    vi.mocked(vscode.workspace.fs.readFile).mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'NoPermissions' }));
    await expect(manager.loadTeamConfig({ strict: true })).rejects.toMatchObject({ code: 'NoPermissions' });
    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
  });
  it.each([
    [{ mode: 'Auto' }, true], [{ mode: 'Auto' }, false],
    [{ mode: 'auto', extra: true }, true], [{ mode: 'command', command: 'npm test\n' }, false],
  ])('restores saved-or-empty roster, reports once, and preserves invalid %j (saved=%s)', async (policy, saved) => {
    const manager = new PersistenceManager(context());
    const agent = new AgentConfigBuilder().fromTemplate('senior-dev').setId('saved').build();
    if (saved) await manager.saveAgents([agent]);
    const original = Buffer.from(JSON.stringify({ members: [agent], mcpServers: [], workflows: [], completionVerification: policy }));
    state.files.set(TEAM, original);
    const { host, functions } = startupFunctions(manager);
    await expect(functions.migrateLegacySingletonCustomGateways()).resolves.toBeUndefined();
    expect(host.hydratedLegacyTeamAgents).not.toHaveBeenCalled();
    await expect(functions.restoreRoster()).resolves.toBe(true);
    expect(host.sessionManager.create).toHaveBeenCalledTimes(saved ? 1 : 0);
    if (saved) expect(host.sessionManager.create).toHaveBeenCalledWith(expect.objectContaining({ id: 'saved' }), { restoring: true });
    expect(state.files.get(TEAM)).toEqual(original);
    expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled();
    expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1);
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('completionVerification'));
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('team file was not changed'));
    // Recovery is not the verification reader: it carries a distinct invalid result, not missing/disabled.
    const startupRead = await manager.loadTeamConfigForStartup();
    expect(startupRead).toMatchObject({ kind: 'configuration-invalid', error: expect.any(TeamVerificationConfigurationError) });
    await expect(manager.loadTeamConfig()).rejects.toBeInstanceOf(TeamVerificationConfigurationError);
    expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1);
  });

  it('startup recovery does not swallow unrelated errors', async () => {
    const manager = new PersistenceManager(context());
    vi.spyOn(manager, 'loadTeamConfig').mockRejectedValueOnce(new Error('unexpected host failure'));
    await expect(manager.loadTeamConfigForStartup()).rejects.toThrow('unexpected host failure');
  });

  it('distinguishes absence and a valid policy after the file is explicitly repaired', async () => {
    const manager = new PersistenceManager(context());
    expect(await manager.loadTeamConfigForStartup()).toEqual({ kind: 'ready', document: undefined });
    state.files.set(TEAM, Buffer.from('{"completionVerification":{"mode":"Auto"}}'));
    expect((await manager.loadTeamConfigForStartup()).kind).toBe('configuration-invalid');
    state.files.set(TEAM, Buffer.from('{"members":[],"completionVerification":{"mode":"disabled"}}'));
    expect(await manager.loadTeamConfigForStartup()).toMatchObject({ kind: 'ready', document: { completionVerification: { mode: 'disabled' } } });
  });

  it('integration revocation returns the configuration refusal rather than rejecting outside its handler', async () => {
    state.files.set(TEAM, Buffer.from('{"completionVerification":{"mode":"Auto"}}'));
    const { host, functions } = startupFunctions(new PersistenceManager(context()));
    host.mcpRegistry.set('mcp', integration);
    const showWarning = vi.mocked(vscode.window.showWarningMessage);
    showWarning.mockResolvedValueOnce('Remove & Revoke' as any);
    await expect(functions.removeManagedIntegration('mcp')).resolves.toMatchObject({ ok: false, message: expect.stringContaining('completionVerification') });
    expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled();
  });

  it('MCP addition refuses before saving any host integration when the team policy is invalid', async () => {
    state.files.set(TEAM, Buffer.from('{"completionVerification":{"mode":"Auto"}}'));
    const manager = new PersistenceManager(context());
    const saveHost = vi.spyOn(manager, 'saveHostMcpServers');
    const { functions } = startupFunctions(manager);
    await expect(functions.saveManagedIntegration(undefined, integration)).rejects.toBeInstanceOf(TeamVerificationConfigurationError);
    expect(saveHost).not.toHaveBeenCalled();
    expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled();
    expect(manager.loadHostMcpServers()).toEqual([]);
  });

  it('MCP addition preserves the policy/profile edit ahead of it in the shared queue', async () => {
    const manager = new PersistenceManager(context());
    await manager.saveTeamConfig({ members: [], workflows: [], mcpServers: [], completionVerification: { mode: 'auto' } });
    const { functions } = startupFunctions(manager);
    const editing = manager.updateTeamConfig(current => ({
      ...current!, completionVerification: { mode: 'disabled' }, smartCompactionProfiles: { balanced: { windowPercent: 60 } },
    }));
    const adding = functions.saveManagedIntegration(undefined, integration);
    await Promise.all([editing, adding]);
    expect(manager.loadHostMcpServers()).toEqual([integration]);
    expect(await manager.loadTeamConfig({ strict: true })).toMatchObject({
      completionVerification: { mode: 'disabled' }, smartCompactionProfiles: { balanced: { windowPercent: 60 } },
    });
  });

  it('MCP addition does not replace malformed JSON or save a host server after a failed preflight', async () => {
    const original = Buffer.from('{ broken'); state.files.set(TEAM, original);
    const manager = new PersistenceManager(context());
    const saveHost = vi.spyOn(manager, 'saveHostMcpServers');
    const { functions } = startupFunctions(manager);
    await expect(functions.saveManagedIntegration(undefined, integration))
      .rejects.toThrow('.unode/team.json could not be read. Fix or remove it before editing team configuration.');
    expect(saveHost).not.toHaveBeenCalled();
    expect(state.files.get(TEAM)).toEqual(original);
  });

  it('startup refuses a stale roster migration before overwriting host workspace state', async () => {
    const manager = new PersistenceManager(context());
    const original = new AgentConfigBuilder().fromTemplate('senior-dev').setId('outgoing').build();
    const incoming = new AgentConfigBuilder().fromTemplate('senior-dev').setId('incoming').build();
    await manager.saveTeamConfig({ members: [original], workflows: [], mcpServers: [] });
    const save = manager.saveAgents.bind(manager);
    vi.spyOn(manager, 'saveAgents').mockImplementationOnce((agents, expected) => {
      state.files.set(TEAM, Buffer.from(serializeVersionedTeamFile({
        members: [incoming], workflows: [], mcpServers: [], completionVerification: { mode: 'disabled' },
      })));
      return save(agents, expected);
    });
    const { host, functions } = startupFunctions(manager);
    host.migratePromptTemplateSource = () => true;
    await expect(functions.restoreRoster()).resolves.toBe(true);
    expect(host.showResultNotice).toHaveBeenCalledWith('warning', expect.stringContaining('could not be saved'));
    expect(manager.loadAgents()).toEqual([]);
    expect(host.sessionManager.create).toHaveBeenCalled();
    expect((await manager.loadTeamConfig({ strict: true }))?.members.map((agent) => agent.id)).toEqual(['incoming']);
  });

  it('revokes from the latest queued file members, not the captured live roster', async () => {
    const manager = new PersistenceManager(context());
    const live = { ...new AgentConfigBuilder().fromTemplate('senior-dev').setId('live').build(), mcpServers: ['mcp', 'keep'] };
    const incoming = { ...live, id: 'incoming', name: 'New file member' };
    await manager.saveAgents([live]);
    await manager.saveTeamConfig({ members: [live], workflows: [], mcpServers: [], completionVerification: { mode: 'auto' } });
    const { host, functions } = startupFunctions(manager);
    await manager.saveHostMcpServers([integration]);
    host.mcpRegistry.set('mcp', integration);
    vi.spyOn(host.sessionManager, 'getAll').mockReturnValue([{ config: live }]);
    // The handler has captured the live roster when the modal opens. Another edit commits before
    // revocation enters the persistence queue, with both a different roster and a new policy.
    vi.mocked(vscode.window.showWarningMessage).mockImplementationOnce(async () => {
      await manager.updateTeamConfig((current) => ({
        ...current!, members: [incoming], completionVerification: { mode: 'disabled' },
      }));
      const edited = JSON.parse(Buffer.from(state.files.get(TEAM)!).toString('utf8'));
      edited.members[0].mcpServers = ['mcp', 'keep'];
      state.files.set(TEAM, Buffer.from(JSON.stringify(edited)));
      return 'Remove & Revoke' as any;
    });
    await expect(functions.removeManagedIntegration('mcp')).resolves.toMatchObject({ ok: true });
    const file = await manager.loadTeamConfig({ strict: true });
    expect(file?.members.map((agent) => ({ id: agent.id, name: agent.name })))
      .toEqual([{ id: 'incoming', name: 'New file member' }]);
    // The project reader strips host authority. The targeted write still preserves unrelated declarations.
    expect(file?.members[0].mcpServers).toBeUndefined();
    expect(JSON.parse(Buffer.from(state.files.get(TEAM)!).toString('utf8')).members[0].mcpServers).toEqual(['keep']);
    expect(file?.completionVerification).toEqual({ mode: 'disabled' });
    expect(manager.loadAgents().map((agent) => ({ id: agent.id, mcpServers: agent.mcpServers })))
      .toEqual([{ id: 'live', mcpServers: ['keep'] }]);
    expect(live.mcpServers).toEqual(['keep']);
    expect(host.mcpHub.unregister).toHaveBeenCalledWith('mcp');
  });

  it('a refused Custom gateway file migration leaves host state untouched and its journal resumable', async () => {
    const manager = new PersistenceManager(context());
    const legacy: AgentConfig = {
      ...new AgentConfigBuilder().fromTemplate('senior-dev').setId('legacy').build(),
      provider: { providerId: 'custom', apiKeySecretName: 'CUSTOM_API_KEY' }, route: undefined,
      backend: undefined, model: 'model', baseUrl: undefined,
    };
    await manager.saveAgents([legacy]);
    const seedLegacy = (members: AgentConfig[]) => state.files.set(TEAM, Buffer.from(JSON.stringify({
      members, workflows: [], mcpServers: [], completionVerification: { mode: 'disabled' },
    })));
    // This is a pre-versioned legacy file; the new writer intentionally cannot create retired routes.
    seedLegacy([legacy]);
    const canonicalHost = manager.loadAgents();
    expect(legacyMigrationRosterSignature((await manager.loadTeamConfig({ strict: true }))!.members))
      .toBe(legacyMigrationRosterSignature(canonicalHost));
    const plan = planLegacyCustomGatewayMigration({
      trusted: true, agents: canonicalHost, legacyGlobalEndpoint: 'https://gateway.example/v1',
      nextOpaqueId: () => 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
    expect(plan.entries).toHaveLength(1);
    const journal = { schemaVersion: 1, sourceAgentIds: ['legacy'], plan };
    state.values.set(JOURNAL, journal);
    const { host, functions } = startupFunctions(manager);
    host.hydratedLegacyTeamAgents = vi.fn((agents: AgentConfig[]) => agents) as any;
    // A pending journal may already have imported its profile before a crash. Reuse the exact
    // planned profile; resumption must not import a new identity or ask for approval again.
    host.loadCustomGatewayRegistryOrFallback.mockResolvedValue({ profiles: plan.entries.map((entry) => ({ ...entry })) });
    const save = manager.saveAgents.bind(manager);
    const saveAgents = vi.spyOn(manager, 'saveAgents').mockImplementationOnce((agents, expected) => {
      seedLegacy([{ ...legacy, id: 'incoming' }]);
      return save(agents, expected);
    });
    await functions.migrateLegacySingletonCustomGateways();
    expect(host.showResultNotice).toHaveBeenCalledWith('warning', expect.stringContaining('team roster changed'));
    expect(manager.loadAgents()).toEqual(canonicalHost);
    expect(state.values.get(JOURNAL)).toEqual(journal);
    expect((await manager.loadTeamConfig({ strict: true }))?.members.map((agent) => agent.id)).toEqual(['incoming']);

    // Explicit repair restores the intended roster. The same actual migration consumes the retained
    // journal, saves the local route and leaves the portable source intact.
    seedLegacy([legacy]);
    const sourceBytes = state.files.get(TEAM);
    await functions.migrateLegacySingletonCustomGateways();
    expect(saveAgents).toHaveBeenCalledTimes(2);
    expect(host.resolveDefaultProvider).toHaveBeenCalledExactlyOnceWith(true);
    const migrated = applyLegacyCustomGatewayMigration(canonicalHost, plan);
    expect(manager.loadAgents()).toEqual([expect.objectContaining({ route: migrated[0].route, executePreference: legacy.executePreference })]);
    expect(manager.loadAgents()[0].importedTeamMember).toBeUndefined();
    expect(state.files.get(TEAM)).toEqual(sourceBytes);
    expect((await manager.loadTeamConfig({ strict: true }))?.completionVerification).toEqual({ mode: 'disabled' });
    expect(state.values.get(JOURNAL)).toBeUndefined();
    // Ambient schema warnings are expected; a resumed journal must not open a migration modal.
    expect(vi.mocked(vscode.window.showWarningMessage).mock.calls.every((args) => args.length === 1)).toBe(true);
  });
});

describe('v0.9.100: a team file with typed Custom roles is the startup roster', () => {
  // No role template, so no legacy-command or prompt migration has a reason to write the file during startup.
  const custom = (id: string, role: string): AgentConfig => ({
    ...new AgentConfigBuilder().setId(id).setName(`Agent ${id}`).setSystemPrompt('Do the work.').build(), skill: 'documentation', role,
  });
  const createdRoles = (host: ReturnType<typeof startupFunctions>['host']) =>
    vi.mocked(host.sessionManager.create).mock.calls.map(([config]) => [(config as AgentConfig).id, (config as AgentConfig).role]);

  it('restores the file members with their typed roles (the file is not ignored) and does not rewrite the file', async () => {
    const manager = new PersistenceManager(context());
    await manager.saveTeamConfig({ members: [custom('a', 'System Integrator'), custom('b', 'Image and Video Editor'), custom('c', '图像编辑')],
      workflows: [], mcpServers: [] });
    const written = state.files.get(TEAM);
    vi.mocked(vscode.workspace.fs.writeFile).mockClear();
    const { host, functions } = startupFunctions(manager);
    await expect(functions.restoreRoster()).resolves.toBe(true);
    expect(createdRoles(host)).toEqual([['a', 'System Integrator'], ['b', 'Image and Video Editor'], ['c', '图像编辑']]);
    expect(vscode.window.showWarningMessage).not.toHaveBeenCalledWith(expect.stringContaining('ignored'));
    expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled();
    expect(state.files.get(TEAM)).toBe(written);
  });

  it('a hand-edited role loads cleaned with the adjustment notice; the file bytes stay as they were', async () => {
    const manager = new PersistenceManager(context());
    const original = Buffer.from(serializeVersionedTeamFile({ members: [custom('a', ' System\u0000Integrator '), custom('b', 'p\u0000m')],
      workflows: [], mcpServers: [] }));
    state.files.set(TEAM, original);
    const { host, functions } = startupFunctions(manager);
    await expect(functions.restoreRoster()).resolves.toBe(true);
    expect(createdRoles(host)).toEqual([['a', 'SystemIntegrator'], ['b', 'pm']]);
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('members[0].role was cleaned'));
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('members[1].role was cleaned and is now the built-in role "pm"'));
    expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled();
    expect(state.files.get(TEAM)).toBe(original);
  });
});
