import { refreshAdminPolicy } from '../../settings/AuthoritySettings';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { AgentConfigBuilder, DEFAULT_MODEL_TIERS, modelForRole, ROLE_TEMPLATES, SKILL_LIBRARY } from '../../roles/RoleConfig';
import { memberModelUpdate, modelOriginAfterSave } from '../../models/MemberModelDefault';
import { latestFamilyModel, newerFamilyModel } from '../../models/ModelFamily';
import { withRouteModel } from '../../routes/RouteMigration';
import { SkillResolver } from '../../roles/SkillResolver';
import { agentBuilderTools, builderCarriesInstanceTools } from '../../roles/AgentBuilderTools';
import { AgentRosterEdits } from '../AgentRosterEdits';
import { overlayRecoveredMemberChoices } from '../rosterRecoveryChoices';
import type { AgentBuilderSavePayload } from '../../views/AgentBuilderPanel';
import type { AgentConfig } from '../../types';
import { applySavedPermissionRestore, savedCommandPreference, restoredCommandTools, type SavedCommandPreference } from '../../state/SavedPermissionRestore';
import { isExecutePreference } from '../../roles/BuiltinToolDefaults';
import { describeAgentBuilderSaveProblem, parseAgentBuilderSavePayload, renderAgentBuilderHtml, type AgentBuilderViewModel } from '../../views/AgentBuilderPanel';
import { parseSkillCatalog } from '../../marketplace/catalog';
import { bootWebviewScript, type WebviewElement } from '../../views/__tests__/support/webviewBoot';
import * as vscode from 'vscode';
import { PersistenceManager } from '../../state/PersistenceManager';
import type { TeamFileDocument } from '../../state/TeamFileSchema';
import { applySavedPermissions, enforceImportedTeamScope, importedTeamBlocksTool, narrowImportedTeamMember, seedPortableTeamMembers } from '../../state/TeamRosterRestore';
import { agentExecutionChanged, pureModelEdit } from '../../session/agentExecutionChange';
import { SessionManager } from '../../session/SessionManager';
import { MessageBus } from '../../bus/MessageBus';
import { FakeWorker } from '../../session/__tests__/support/hostStopHarness';
import { isCodexNativeImageBinding, parseAgentMediaModels } from '../../models/MediaModelSelection';
import { pickMediaModelId } from '../../media/mediaCapabilityPrompts';
import { MetadataRedirectSlots } from '../../models/MetadataRedirectNotice';
import {
  BUILTIN_CONNECTION_REGISTRY, connectionIdForProviderId, providerRefForConnectionId, routeForConnectionId,
} from '../../routes/ConnectionRegistry';

// A small in-memory project folder, so the custom-role round trip below can use the real PersistenceManager.
const disk = vi.hoisted(() => ({ files: new Map<string, Uint8Array>() }));
vi.mock('vscode', () => ({
  window: { showWarningMessage: vi.fn() },
  Uri: { file: (fsPath: string) => ({ fsPath, scheme: 'file' }),
    joinPath: (uri: { fsPath: string }, ...parts: string[]) => ({ fsPath: [uri.fsPath, ...parts].join('/'), scheme: 'file' }) },
  workspace: { workspaceFolders: [{ uri: { fsPath: '/workspace', scheme: 'file' } }], fs: {
    readFile: vi.fn(async (uri: { fsPath: string }) => {
      const bytes = disk.files.get(uri.fsPath); if (!bytes) throw Object.assign(new Error('missing'), { code: 'FileNotFound' }); return bytes;
    }),
    createDirectory: vi.fn(async () => {}),
    writeFile: vi.fn(async (uri: { fsPath: string }, bytes: Uint8Array) => { disk.files.set(uri.fsPath, Buffer.from(bytes)); }),
  } },
}));

const source = ts.createSourceFile('extension.ts', readFileSync('src/extension.ts', 'utf8'), ts.ScriptTarget.Latest, true);
function declaration(name: string) {
  const node = source.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!node) throw new Error(`Missing actual ${name}`);
  return ts.transpileModule(node.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

/** Run the actual extension handler (not a mirrored save algorithm); all I/O and restart hooks are fakes. */
function fixture(current?: AgentConfig, backendKind = 'openai-compat') {
  const sessions = current ? [{ id: current.id, config: current, status: 'stopped' }] : [];
  let revision = 0; const writes: AgentConfig[][] = [];
  const persist = vi.fn(async (rows: AgentConfig[]) => { writes.push(structuredClone(rows)); });
  const agentRosterEdits = new AgentRosterEdits({ members: () => sessions.map(s => s.config), revision: () => revision,
    currentWorkspace: () => true, persist });
  const sessionManager = { get: (id: string) => sessions.find(s => s.id === id), getAll: () => sessions,
    publishEditedConfig: SessionManager.prototype.publishEditedConfig,
    coordinatorAgentId: current?.role === 'pm' ? current.id : undefined, schedules: new Map(),
    resultWork: () => [], retryAsyncDelegationWake: vi.fn(), resumeReviewContinuations: vi.fn(),
    editConversationDestination: vi.fn(async (..._args: unknown[]): Promise<string | { kind: string; reason: string }> => 'ordinary'),
    configEdited: vi.fn(async () => {}), stop: vi.fn(async () => {}), restart: vi.fn(async () => {}), prepareToolRevocation: vi.fn(async () => {}),
    returnQueuedPersonMessages: vi.fn(),
    create: vi.fn((config: AgentConfig) => { sessions.push({ id: config.id, config, status: 'stopped' }); revision++; }) };
  const capabilities = { skills: true, playbooks: true, mcp: true, modelParams: new Set() };
  const host = {
    enforceImportedTeamScope, importedTeamBlocksTool, narrowImportedTeamMember,
    portableTeamScope: () => ({ workspaceRoot: process.cwd(), trusted: true }),
    portableTeamRow: new Function(`${declaration('portableTeamRow')}; return portableTeamRow;`)(),
    teamFileToolOffNotice: new Function(`${declaration('teamFileToolOffNotice')}; return teamFileToolOffNotice;`)(),
    outputChannel: { warn: vi.fn() },
    persistence: { loadTeamConfig: vi.fn(async (): Promise<TeamFileDocument | undefined> => undefined),
      loadTeamConfigForStartup: vi.fn<() => ReturnType<PersistenceManager['loadTeamConfigForStartup']>>()
        .mockResolvedValue({ kind: 'ready', document: undefined }),
      loadTeamConfigForEdit: vi.fn(async (): Promise<TeamFileDocument | undefined> => undefined) }, stopPreparingMessages: vi.fn(),
    agentRosterEdits, agentBuilderTools, isExecutePreference, sessionManager, hostShutdown: { started: false }, effectiveConnectionRegistry: {}, ROLE_TEMPLATES, SKILL_LIBRARY,
    applySavedPermissionRestore, savedCommandPreference, restoredCommandTools, shouldRestartAfterAgentConfigEdit: () => false,
    skillResolver: new SkillResolver(SKILL_LIBRARY), AgentConfigBuilder,
    connectionIdForProviderId: () => 'roam', providerRefForConnectionId: () => ({ providerId: 'roam' }),
    connectionProfile: () => ({ availability: 'available', backendKind, kind: 'openai-compatible',
      presentation: { displayName: 'Test', endpointDefault: 'https://example.invalid' }, capabilities }),
    loadMarketplaceCatalog: async () => ({ skills: [] }),
    applyPlaybooks: (prompt: string) => prompt, defaultBackendKind: () => 'openai-compat',
    routeForConnectionId: () => ({ test: true }), capabilityViolations: () => [],
    recordSystemPromptSave: (config: AgentConfig, prompt: string) => { config.systemPrompt = prompt; },
    migratePromptTemplateSource: () => {}, recordCustomRoleSave: () => {}, retainReplacedPrompt: () => {},
    iconForSavedAgent: () => 'A', rosterIcons: () => [], mcpRegistry: new Map(),
    removingIntegrations: new Set<string>(),
    discoveredContextWindow: () => undefined, decideContextWindowMeasurement: () => ({ applied: false }),
    scheduleTeamRulesOnRosterChange: vi.fn(), teamViewProvider: { refresh: vi.fn() }, chatViewProvider: { refresh: vi.fn() },
    MarketplacePanel: { refreshCurrent: vi.fn() }, SettingsPanel: { refreshProvidersCurrent: vi.fn() },
    notifyPmRosterChange: vi.fn(), backendKindChangeNotice: () => '',
    // v0.9.101 (H2a audit H2a-1): the real comparison, as the extension imports it.
    agentExecutionChanged, pureModelEdit,
    modelOriginAfterSave, DEFAULT_MODEL_TIERS, modelForRole,
    freshDefaultModel: vi.fn(async (_connectionId: string, seed: string) => seed),
    notifyDefaultModelChanged: vi.fn(),
    // v0.9.101 (the access table): an agent edit re-judges its rows.
    accessInputsChanged: vi.fn(),
    parseAgentMediaModels,
    isCodexNativeImageBinding,
    mediaConnectionProfile: (id: string) => id === 'unode' ? { apiKeySecretName: 'unode-key' } : undefined,
    secrets: { get: async () => 'test-fixture' },
    imageConnections: { invalidateMember: vi.fn(), modelForConnection: (id: string) => id === 'unode' ? 'gpt-image-2' : undefined,
      supportsModel: (id: string, modelId: string) => id === 'unode' && modelId === 'gpt-image-2' },
  };
  const save = new Function('host', `with (host) { ${declaration('agentBuilderModelSeed')}; ${declaration('handleAgentBuilderSave')}; return handleAgentBuilderSave; }`)(host) as
    (payload: AgentBuilderSavePayload, uri: unknown, isCurrent?: () => boolean, preference?: SavedCommandPreference,
      sourceCurrent?: () => Promise<boolean>) => Promise<{ ok: boolean; message: string }>;
  const payload: AgentBuilderSavePayload = { ...(current ? { id: current.id } : {}), name: 'Edited contract agent', roleKey: 'contract-analyst',
    providerId: 'roam', model: 'test-model', systemPrompt: 'Edited instructions', skillIds: ['documentation'], playbooks: [], mcpServers: [] };
  return { save: (isCurrent?: () => boolean, preference?: SavedCommandPreference, sourceCurrent?: () => Promise<boolean>) =>
    save(payload, {}, isCurrent, preference, sourceCurrent), payload, sessions, persist, writes, host };
}

describe('actual Agent Builder save boundary', () => {
  it('uses a live same-family default even when an account only offers an earlier version', async () => {
    const select = new Function('host', `with (host) { ${declaration('freshDefaultModel')}; return freshDefaultModel; }`)({
      liveModelsForMember: async () => [{ id: 'gpt-6.1-sol' }, { id: 'gpt-5.6-terra' }], latestFamilyModel, newerFamilyModel,
    });
    await expect(select('openai', 'gpt-6.1-terra')).resolves.toBe('gpt-5.6-terra');
  });
  it.each([false, true])('only follows a model field the person left at its default (explicit: %s)', async explicit => {
    const h = fixture();
    h.payload.roleKey = 'pm';
    h.payload.model = DEFAULT_MODEL_TIERS.premium.roam;
    if (explicit) h.payload.modelEdited = true;
    h.host.freshDefaultModel.mockResolvedValue('claude-opus-5-7');
    await expect(h.save()).resolves.toMatchObject({ ok: true });
    expect(h.writes[0][0]).toMatchObject({ model: explicit ? DEFAULT_MODEL_TIERS.premium.roam : 'claude-opus-5-7',
      modelOrigin: explicit ? 'chosen' : 'default' });
    expect(h.host.notifyDefaultModelChanged).toHaveBeenCalledTimes(explicit ? 0 : 1);
  });
  it.each([
    { label: 'keeps the current default on a rename', edited: false, provider: 'roam', model: 'claude-opus-5-6', origin: 'default' },
    { label: 'honors an explicit pick of the old default', edited: true, provider: 'roam', model: 'claude-opus-5-5', origin: 'chosen' },
    { label: 'keeps the submitted model on a changed connection', edited: false, provider: 'unode', model: 'claude-opus-5-5', origin: 'chosen' },
  ])('$label when the open form still shows the old default', async ({ edited, provider, model, origin }) => {
    const current = modelMember('Contract Analyst', 'default').config;
    const h = fixture(current);
    const checkCapabilities = vi.fn(() => []);
    const contextWindow = vi.fn(() => undefined);
    Object.assign(h.host, { effectiveConnectionRegistry: BUILTIN_CONNECTION_REGISTRY, routeForConnectionId,
      providerRefForConnectionId, connectionIdForProviderId, capabilityViolations: checkCapabilities, discoveredContextWindow: contextWindow });
    const roleKey = 'contract-analyst';
    const role = { id: roleKey, name: current.name, role: current.role, systemPrompt: current.systemPrompt,
      skillIds: [], playbookIds: [], model: current.model, providerId: 'roam' };
    const models = [{ id: current.model, name: 'Opus 5.5' }];
    const view: AgentBuilderViewModel = {
      mode: 'edit', agent: { ...role, id: current.id, roleKey, roleLabel: current.role, playbooks: [], mcpServers: [] },
      roles: [role], providers: [{ id: 'roam', name: 'Roam', models }, { id: 'unode', name: 'Unode', models }],
      capabilities: [], mcpServers: [], catalog: { agents: [], skills: [], mcp: [] }, skillLibraryUrl: '',
    };
    const page = bootWebviewScript(renderAgentBuilderHtml({ cspSource: 'fixture:' } as never, view), {
      initialValues: { role: roleKey, name: current.name, provider: 'roam', model: current.model, systemPrompt: current.systemPrompt },
    });
    // The open form keeps its original model field while the host upgrades the roster entry.
    h.sessions[0].config = withRouteModel(current, 'claude-opus-5-6');
    page.elements.get('name')!.value = 'Renamed Analyst';
    page.elements.get('provider')!.value = provider;
    if (edited) {
      page.dispatchElementEvent(page.elements.get('model')!, 'focus');
      const option = page.elements.get('modelOptions')!.firstChild as WebviewElement;
      expect(option.dataset).toMatchObject({ modelId: 'claude-opus-5-5' });
      page.dispatchElementEvent(option, 'click');
    }
    for (const click of page.listeners.click ?? []) {
      click({ target: { closest: (selector: string) => selector === '#saveButton' ? {} : null } });
    }
    const message = page.postedMessages.find((entry): entry is { command: 'save'; payload: unknown } =>
      (entry as { command?: string }).command === 'save');
    const parsed = parseAgentBuilderSavePayload(message?.payload, view);
    expect(parsed).toMatchObject({ id: current.id, name: 'Renamed Analyst', providerId: provider, model: 'claude-opus-5-5' });
    expect(parsed?.modelEdited).toBe(edited ? true : undefined);
    Object.assign(h.payload, parsed);
    await expect(h.save()).resolves.toMatchObject({ ok: true });
    const expected = { name: 'Renamed Analyst', model, modelOrigin: origin, route: { connectionId: provider, modelId: model } };
    expect(h.writes.at(-1)?.[0]).toMatchObject(expected);
    expect(h.sessions[0].config).toMatchObject(expected);
    expect(checkCapabilities).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model, route: expect.objectContaining(expected.route) }),
      BUILTIN_CONNECTION_REGISTRY);
    expect(contextWindow).toHaveBeenCalledExactlyOnceWith(provider, model);
    expect(h.host.sessionManager.editConversationDestination.mock.calls[0][1]).toMatchObject(expected);
  });
  it.each([true, false])('renames a held Codex member without deciding its command review (file offers commands: %s)', async canReview => {
    const source = new AgentConfigBuilder().fromTemplate('contract-analyst').build();
    const limits = new Map([[source.id, canReview ? ['read', 'execute'] : ['read']]]);
    const [current] = seedPortableTeamMembers([source], { workspaceRoot: process.cwd(), trusted: true, limits });
    const h = fixture(current, 'codex');
    h.payload.skillIds = current.skills?.map(skill => skill.id) ?? [];
    h.payload.executePreference = undefined;
    await expect(h.save()).resolves.toMatchObject({ ok: true });
    expect(h.writes[0][0]).toMatchObject({ name: h.payload.name, executePreference: 'deny' });
    expect(h.writes[0][0].importedTeamMember?.commandsReviewed).toBeUndefined();
    expect(h.writes[0][0].allowedTools).not.toContain('execute');
  });

  it.each([
    { roleKey: 'contract-analyst', skill: 'documentation', label: 'Write files', allowed: ['read'] },
    { roleKey: 'pm', skill: 'project-management', label: 'Delegate tasks', allowed: ['read', 'write'] },
  ])('explains a blocked $label choice before saving', async ({ roleKey, skill, label, allowed }) => {
    const source = { ...new AgentConfigBuilder().fromTemplate(roleKey as keyof typeof ROLE_TEMPLATES).build(),
      skills: [], allowedTools: allowed };
    const limits = new Map([[source.id, allowed]]);
    const [current] = seedPortableTeamMembers([source], { workspaceRoot: process.cwd(), trusted: true, limits });
    const h = fixture(current);
    Object.assign(h.payload, { roleKey, skillIds: [skill] });
    await expect(h.save()).resolves.toEqual({ ok: false, message: `The team file keeps ${label} off for this agent. No changes were saved.` });
    expect(h.persist).not.toHaveBeenCalled();
  });

  it.each(['allow', 'deny', undefined] as const)('records an imported command choice only when the person used the switch, Off included (%s)', async choice => {
    const source = new AgentConfigBuilder().fromTemplate('contract-analyst').build();
    const [current] = seedPortableTeamMembers([source], { workspaceRoot: process.cwd(), trusted: true });
    const h = fixture(current);
    h.host.persistence.loadTeamConfigForStartup.mockResolvedValue({ kind: 'ready', imported: true,
      document: { members: [source], mcpServers: [], workflows: [] } });
    h.payload.executePreference = choice;
    await expect(h.save()).resolves.toMatchObject({ ok: true });
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0][0]).toMatchObject({ name: h.payload.name, executePreference: choice ?? 'deny',
      importedTeamMember: current.importedTeamMember });
    expect(h.writes[0][0].importedTeamMember?.commandsReviewed).toBe(choice ? true : undefined);
    expect(h.writes[0][0].allowedTools?.includes('execute')).toBe(choice === 'allow');
  });

  it('records only the tools the person switched, so trust given later applies the others', async () => {
    const source = new AgentConfigBuilder().fromTemplate('contract-analyst').build();
    const limits = new Map([[source.id, ['read', 'search', 'message', 'write', 'execute']]]);
    const scope = { workspaceRoot: process.cwd(), trusted: false, limits };
    const [restricted] = seedPortableTeamMembers([{ ...source, skills: undefined, allowedTools: ['read', 'search', 'message'] }], scope);
    const renamed = fixture(restricted);
    renamed.payload.skillIds = [];
    await expect(renamed.save()).resolves.toMatchObject({ ok: true });
    expect(applySavedPermissions(renamed.writes[0], { ...scope, trusted: true })[0].allowedTools).toEqual(['read', 'search', 'message', 'write', 'execute']);
    // Data of 1.0.10 has no marker. A switch made there before trust is recorded too.
    const { savedPermissionsApplied: _marker, ...older } = restricted.importedTeamMember!;
    const olderSwitched = fixture({ ...restricted, importedTeamMember: older });
    await expect(olderSwitched.save()).resolves.toMatchObject({ ok: true });
    expect(olderSwitched.writes[0][0].importedTeamMember?.reviewedTools).toEqual(['write']);
    const switched = fixture(restricted);
    await expect(switched.save()).resolves.toMatchObject({ ok: true });
    expect(switched.writes[0][0].importedTeamMember?.reviewedTools).toEqual(['write']);
    const off = fixture(switched.writes[0][0]);
    off.payload.skillIds = [];
    await expect(off.save()).resolves.toMatchObject({ ok: true });
    expect(applySavedPermissions(off.writes[0], { ...scope, trusted: true })[0].allowedTools).not.toContain('write');
  });

  it.each([0, 60])('refuses an imported command grant when the portable member changes before commit (%i ms)', async latencyMs => {
    const source = new AgentConfigBuilder().fromTemplate('contract-analyst').build();
    const [current] = seedPortableTeamMembers([source], { workspaceRoot: process.cwd(), trusted: true });
    const h = fixture(current);
    h.host.persistence.loadTeamConfigForStartup.mockResolvedValueOnce({ kind: 'ready', imported: true,
      document: { members: [source], mcpServers: [], workflows: [] } });
    h.host.persistence.loadTeamConfigForStartup.mockImplementation(async () => {
      if (latencyMs) await new Promise<void>(resolve => setTimeout(resolve, latencyMs));
      return { kind: 'ready', imported: true,
        document: { members: [{ ...source, executePreference: 'deny' }], mcpServers: [], workflows: [] } };
    });
    h.payload.executePreference = 'allow';
    await expect(h.save()).resolves.toMatchObject({ ok: false });
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.sessions[0].config).toBe(current);
  });

  it.each([0, 60])('keeps an imported permission off if the local store fails (%i ms)', async latencyMs => {
    const source = new AgentConfigBuilder().fromTemplate('contract-analyst').build();
    const [current] = seedPortableTeamMembers([source], { workspaceRoot: process.cwd(), trusted: true });
    const h = fixture(current);
    h.host.persistence.loadTeamConfigForStartup.mockResolvedValue({ kind: 'ready', imported: true,
      document: { members: [source], mcpServers: [], workflows: [] } });
    h.persist.mockImplementationOnce(async () => {
      if (latencyMs) await new Promise<void>(resolve => setTimeout(resolve, latencyMs));
      throw new Error('local test store unavailable');
    });
    h.payload.executePreference = 'allow';
    await expect(h.save()).resolves.toEqual({ ok: false, message: 'Changes were not saved. Try saving again.' });
    expect(h.sessions[0].config).toBe(current);
    expect(h.sessions[0].config.allowedTools).not.toContain('execute');
    expect(h.writes).toEqual([]);
  });
  it('saves Claude subagents Off then On and stops the old process on each change', async () => {
    const current = { ...new AgentConfigBuilder().fromTemplate('contract-analyst').build(), backend: 'claude' as const };
    const h = fixture(current, 'claude');
    h.sessions[0].status = 'running';
    h.payload.disableNativeSubagents = true;
    expect((await h.save()).ok).toBe(true);
    expect(h.writes[0][0].disableNativeSubagents).toBe(true);
    h.payload.disableNativeSubagents = false;
    expect((await h.save()).ok).toBe(true);
    expect(h.writes[1][0].disableNativeSubagents).toBe(false);
    expect(h.host.sessionManager.stop).toHaveBeenCalledTimes(2);
    expect(h.host.stopPreparingMessages).toHaveBeenCalledWith([current.id]);
  });

  it('does not re-enable Claude subagents when a team file requires Off', async () => {
    const current = { ...new AgentConfigBuilder().fromTemplate('contract-analyst').build(), backend: 'claude' as const };
    const h = fixture(current, 'claude');
    h.host.persistence.loadTeamConfigForEdit.mockResolvedValue({ version: '1.0', members: [{ ...current, disableNativeSubagents: true }], mcpServers: [], workflows: [] });
    h.payload.disableNativeSubagents = false;
    expect((await h.save()).ok).toBe(true);
    expect(h.writes[0][0].disableNativeSubagents).toBe(true);
    expect(h.host.sessionManager.stop).not.toHaveBeenCalled();
  });

  it('refuses a malformed team file with the fixed repair hint before writing or stopping', async () => {
    const current = { ...new AgentConfigBuilder().fromTemplate('contract-analyst').build(), backend: 'claude' as const };
    const h = fixture(current, 'claude');
    h.sessions[0].status = 'running';
    h.payload.disableNativeSubagents = true;
    const team = '/workspace/.unode/team.json';
    const original = Buffer.from('{malformed-fixture');
    disk.files.set(team, original);
    const update = vi.fn(async () => {});
    const persistence = new PersistenceManager({ workspaceState: {
      get: (_key: string, fallback: unknown) => fallback, keys: () => [], update,
    } } as never, undefined, () => '/workspace');
    h.host.persistence.loadTeamConfig.mockImplementation(() => persistence.loadTeamConfig({ strict: true }));
    h.host.persistence.loadTeamConfigForEdit.mockImplementation(() => persistence.loadTeamConfigForEdit());
    vi.mocked(vscode.workspace.fs.writeFile).mockClear();
    vi.mocked(vscode.workspace.fs.createDirectory).mockClear();
    try {
      await expect(h.save()).rejects.toMatchObject({ message: '.unode/team.json could not be read. Fix or remove it before editing team configuration.' });
      expect(h.persist).not.toHaveBeenCalled();
      expect(h.writes).toEqual([]);
      expect(update).not.toHaveBeenCalled();
      expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled();
      expect(vscode.workspace.fs.createDirectory).not.toHaveBeenCalled();
      expect(disk.files.get(team)).toEqual(original);
      expect(h.sessions[0].config).toBe(current);
      expect(h.host.sessionManager.stop).not.toHaveBeenCalled();
      expect(h.host.stopPreparingMessages).not.toHaveBeenCalled();
      expect(h.host.sessionManager.configEdited).not.toHaveBeenCalled();
    } finally {
      disk.files.delete(team);
    }
  });

  it('S1b reports a committed but held destination accurately and still refreshes every saved input', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').build();
    const h = fixture(current);
    h.host.sessionManager.editConversationDestination.mockImplementationOnce(async (...args) => {
      expect(await (args[4] as () => Promise<boolean>)()).toBe(true);
      return { kind: 'committed-held', reason: 'The settings were saved, but the conversation is held.' };
    });
    const result = await h.save();
    expect(result).toMatchObject({ ok: true });
    expect(result.message).toContain('settings were saved');
    expect(result.message).toContain('using the assumed 1,048,576-token default.');
    expect(h.writes).toHaveLength(1);
    expect(h.host.scheduleTeamRulesOnRosterChange).toHaveBeenCalledOnce();
    expect(h.host.accessInputsChanged).toHaveBeenCalledWith(current.id);
    expect(h.host.teamViewProvider.refresh).toHaveBeenCalledOnce();
    expect(h.host.chatViewProvider.refresh).toHaveBeenCalledOnce();
    expect(h.host.MarketplacePanel.refreshCurrent).toHaveBeenCalledOnce();
  });

  it('S1b displays the specific refusal reason before any roster commit', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').build();
    const h = fixture(current);
    h.host.sessionManager.editConversationDestination.mockResolvedValueOnce({ kind: 'cancelled', reason: 'A previous handoff may have been sent.' });
    expect(await h.save()).toMatchObject({ ok: false, message: 'A previous handoff may have been sent.' });
    expect(h.writes).toHaveLength(0);
  });

  it('S1a forwards a pure model-only save without classifying it as a destructive edit', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').build();
    const h = fixture(current);
    expect((await h.save()).ok).toBe(true);
    h.host.sessionManager.configEdited.mockClear();
    h.payload.model = 'test-model-retuned';
    expect((await h.save()).ok).toBe(true);
    expect(h.host.sessionManager.configEdited).toHaveBeenCalledExactlyOnceWith(current.id, {
      backendKindChanged: false, executionChanged: true, modelOnly: true,
    });
  });

  it('keeps saved tuning when switching to a CLI and saves changes made there', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').build();
    current.modelParams = { temperature: 0.23, top_p: 0.72, stream: false };
    const h = fixture(current, 'codex');
    expect((await h.save()).ok).toBe(true);
    expect(h.writes[0][0].modelParams).toEqual(current.modelParams);

    h.payload.modelParams = { ...current.modelParams, temperature: 0.32 };
    expect((await h.save()).ok).toBe(true);
    expect(h.writes[1][0].modelParams).toEqual({ temperature: 0.32, top_p: 0.72, stream: false });
  });

  it('preserves the old image default if writing the new connection fails after the model saves', async () => {
    const values = { imageGenerationConnection: 'custom:official', imageGenerationModel: 'gpt-image-2.6-flare' };
    const refresh = vi.fn();
    const host = {
      imageDefaultUpdate: undefined,
      mediaConnectionProfile: (id: string) => id === 'unode' ? { apiKeySecretName: 'unode-key' } : undefined,
      imageConnections: { refresh },
      vscode: { workspace: { getConfiguration: () => ({}) } },
      selectedImageConnection: () => values.imageGenerationConnection,
      readImageGenerationModel: () => values.imageGenerationModel,
      updateUserAuthoritySetting: async (key: keyof typeof values, value: string) => {
        if (key === 'imageGenerationConnection') throw new Error('connection write failed');
        values[key] = value;
      },
    };
    const save = new Function('host', `with (host) { ${declaration('saveImageDefault')}; return saveImageDefault; }`)(host);
    await expect(save({ connectionId: 'unode', modelId: 'gpt-image-2' })).rejects.toThrow('connection write failed');
    expect(values).toEqual({ imageGenerationConnection: 'custom:official', imageGenerationModel: 'gpt-image-2.6-flare' });
    expect(host.imageDefaultUpdate).toBeUndefined();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('saves media choices independently and preserves them during permission-only restore', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').build();
    current.mediaModels = { transcription: 'off' };
    const h = fixture(current);
    const imageGeneration = { connectionId: 'unode', modelId: 'gpt-image-2' };
    h.payload.mediaModels = { imageGeneration };
    expect((await h.save()).ok).toBe(true);
    expect(h.sessions[0].config.mediaModels).toEqual({ imageGeneration, transcription: 'off' });
    expect(h.writes[0][0].mediaModels).toEqual(h.sessions[0].config.mediaModels);
    expect(h.host.imageConnections.invalidateMember).toHaveBeenCalledExactlyOnceWith(current.id);
    Object.assign(h.payload, { permissionRestoreOnly: true, allowedToolCeiling: ['read'], mediaModels: { transcription: 'inherit' } });
    expect((await h.save()).ok).toBe(true);
    expect(h.sessions[0].config.mediaModels).toEqual({ imageGeneration, transcription: 'off' });
  });
  // v0.9.111 (slice C1, design §5.1): the Codex native choice needs no API key, and only a Codex agent may newly choose it.
  it('saves the Codex native image choice on a Codex agent without an API key, and refuses it on another agent', async () => {
    const NATIVE = { connectionId: 'codex-cli', modelId: 'unode-codex-native-image-v1' };
    const codex = fixture(new AgentConfigBuilder().fromTemplate('contract-analyst').build(), 'codex');
    codex.payload.mediaModels = { imageGeneration: NATIVE };
    const saved = await codex.save();
    expect(saved.ok, saved.message).toBe(true);
    expect(codex.sessions[0].config.mediaModels).toEqual({ imageGeneration: NATIVE });
    const other = fixture(new AgentConfigBuilder().fromTemplate('contract-analyst').build());
    other.payload.mediaModels = { imageGeneration: NATIVE };
    await expect(other.save()).resolves.toMatchObject({ ok: false, message: expect.stringContaining('applies only to a Codex agent') });
    expect(other.persist).not.toHaveBeenCalled();
  });

  it('saves an unlisted image model on a configured connection', async () => {
    const h = fixture(new AgentConfigBuilder().fromTemplate('contract-analyst').build());
    const imageGeneration = { connectionId: 'unode', modelId: 'unlisted-image' };
    h.payload.mediaModels = { imageGeneration };
    await expect(h.save()).resolves.toMatchObject({ ok: true });
    expect(h.persist).toHaveBeenCalledOnce();
    expect(h.writes[0][0].mediaModels).toEqual({ imageGeneration });
    expect(h.sessions[0].config.mediaModels).toEqual({ imageGeneration });
  });
  it('uses the image model listing as a hint and accepts an exact typed ID', async () => {
    const pick = vi.fn(async (rows: unknown[]) => rows[0]);
    const input = vi.fn(async () => 'Unlisted/Image-v2');
    const profile = { id: 'unode', revision: 1, apiKeySecretName: 'unode-key', presentation: { displayName: 'Unode' } };
    const host = { effectiveConnectionRegistry: { profiles: [profile] },
      featureEnvironmentKeyAvailable: () => false,
      mediaConnectionProfile: () => profile, resolveModelCatalogBaseUrl: () => 'https://example.invalid/v1',
      mediaCapabilities: { list: () => [{ operation: 'imageGeneration', modelId: 'gpt-image-2', source: 'built-in' }] },
      pickMediaModelId, MetadataRedirectSlots,
      secrets: { get: async () => 'fixture' }, ensureModelPickerConsent: async () => {}, hostOf: () => 'example.invalid',
      hasMetadataConsent: () => true, vscode: { window: { showQuickPick: pick, showInputBox: input } },
      mediaModelCatalog: { list: async () => [
        { id: 'advertised-image', source: 'endpoint', supportedEndpointTypes: ['image-generation'] },
        { id: 'gpt-image-2', source: 'endpoint' },
      ] },
    };
    const choose = new Function('host', `with (host) { ${declaration('unodeChatAudioAvailable')}; ${declaration('knownMediaModels')}; ${declaration('pickMemberMediaModel')}; return pickMemberMediaModel; }`)(host);
    await expect(choose('image-generation', () => true)).resolves.toEqual({ connectionId: 'unode', modelId: 'Unlisted/Image-v2' });
    expect(pick.mock.calls[1][0]).toEqual([
      { label: 'Enter model ID…' },
      { label: 'gpt-image-2', description: 'Built-in preset', modelId: 'gpt-image-2' },
      { label: 'advertised-image', description: 'advertised-image · Listed for this task', modelId: 'advertised-image' },
    ]);
    expect(input).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: 'Enter the exact model ID on Unode' }));
  });
  it('chooses the Unode chat audio preset and stores its method through Agent Builder save', async () => {
    const endpointBase = 'https://www.unodetech.xyz/v1';
    const profile = { id: 'unode', revision: 1, apiKeySecretName: 'unode-key', presentation: { displayName: 'Unode' } };
    const pick = vi.fn(async (rows: Array<{ label: string }>) => rows.find(row => row.label === 'gemini-4-neon'));
    const input = vi.fn();
    const pickerHost = {
      effectiveConnectionRegistry: { profiles: [profile] }, UNODE_DEFAULT_BASE_URL: endpointBase,
      mediaConnectionProfile: () => profile, resolveModelCatalogBaseUrl: () => endpointBase,
      mediaCapabilities: { list: () => [] }, pickMediaModelId, MetadataRedirectSlots,
      secrets: { get: async () => 'fixture' }, ensureModelPickerConsent: async () => {}, hostOf: () => 'www.unodetech.xyz',
      hasMetadataConsent: () => true, vscode: { window: { showQuickPick: pick, showInputBox: input } },
      mediaModelCatalog: { list: async () => [] },
    };
    const choose = new Function('host', `with (host) { ${declaration('unodeChatAudioAvailable')}; ${declaration('knownMediaModels')}; ${declaration('pickMemberMediaModel')}; return pickMemberMediaModel; }`)(pickerHost);
    const model = await choose('audio-transcription', () => true, 'unode');
    expect(model).toEqual({ connectionId: 'unode', modelId: 'gemini-4-neon', method: 'chat-audio' });
    expect(pick).toHaveBeenCalledOnce();
    expect(input).not.toHaveBeenCalled();
    const saved = fixture(new AgentConfigBuilder().fromTemplate('contract-analyst').build());
    saved.payload.mediaModels = { transcription: model };
    await expect(saved.save()).resolves.toMatchObject({ ok: true });
    expect(saved.writes[0][0].mediaModels?.transcription).toEqual(model);
    expect(saved.sessions[0].config.mediaModels?.transcription).toEqual(model);
  });

  it('uses the paid web search title and separate session action in the native modal', async () => {
    const showWarningMessage = vi.fn(async (_title: string, _options: unknown, _deny: string, _once: string, session: string) => session);
    const choose = new Function('host', `with (host) { ${declaration('nativeWebAccessApprovalChoice')}; return nativeWebAccessApprovalChoice; }`)({ vscode: { window: { showWarningMessage } } });
    await expect(choose('Researcher', 'USD $0.01/search at list.', true)).resolves.toEqual({ action: 'always' });
    await expect(choose('Researcher', 'Public egress.', false)).resolves.toEqual({ action: 'always' });
    expect(showWarningMessage.mock.calls).toEqual([
      ['Researcher wants to run paid web search.\n\nUSD $0.01/search at list.', { modal: true },
        'Deny', 'Allow this request', 'Allow paid search this session'],
      ['Researcher wants to access the public web.\n\nPublic egress.', { modal: true },
        'Deny', 'Allow this request', 'Allow crew web access this session'],
    ]);
  });
  it('returns the actual newly-added id for the optional human result without changing its default instructions', async () => {
    const h = fixture(); const result = await h.save(); expect(result.ok).toBe(true); const config = h.sessions[0].config;
    expect(result).toMatchObject({ addedMember: { agentId: config.id, name: config.name } });
    expect(config.systemPrompt).toContain(h.payload.systemPrompt); expect(h.persist).toHaveBeenCalledOnce();
  });
  it('does not offer a member-added action for an existing member edit', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').build(); const h = fixture(current); const result = await h.save();
    expect(result.ok).toBe(true); expect(result).not.toHaveProperty('addedMember');
    expect(h.host.SettingsPanel.refreshProvidersCurrent).toHaveBeenCalledOnce();
  });
  it('a custom agent can remove its command skill through the ordinary save lane', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setAllowedTools(['read', 'execute', 'write']).build();
    delete current.roleTemplateKey; delete current.executePreference;
    // v0.9.102: the agent's command came from its Testing skill. A tool no skill gave it is its own and stays (design 3.3).
    current.skills = [SKILL_LIBRARY.testing];
    const h = fixture(current); Object.assign(h.payload, { roleKey: 'custom', customRole: 'Writer', skillIds: ['documentation'] });
    const result = await h.save(); expect(result.ok).toBe(true);
    expect(h.sessions[0].config.allowedTools).not.toContain('execute');
    expect(h.host.sessionManager.prepareToolRevocation).not.toHaveBeenCalled(); expect(h.persist).toHaveBeenCalledOnce();
    expect(h.host.sessionManager.configEdited).toHaveBeenCalledOnce();
  });
  it('the actual recovery port keeps the saved team with its unsaved Off when no team file exists', async () => {
    const statement = source.statements.find(node => ts.isVariableStatement(node)
      && node.declarationList.declarations.some(declaration => declaration.name.getText(source) === 'agentRosterEdits'))!;
    const code = ts.transpileModule(statement.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const saved = new AgentConfigBuilder().fromTemplate('contract-analyst').setId('saved').build();
    const live = structuredClone(saved); const publish = vi.fn(async () => {});
    const host = { AgentRosterEdits, overlayRecoveredMemberChoices, narrowImportedTeamMember, portableTeamScope: () => ({ workspaceRoot: process.cwd(), trusted: true }),
      portableTeamRow: () => undefined, teamRosterRevision: 0, rosterPersistence: 'ready', workspaceBinding: { isStale: () => false },
      sessionManager: { getAll: () => [{ config: live }], prepareRosterReplacement: vi.fn(async () => {}), publishStoppedRoster: publish },
      persistence: { loadTeamConfigForStartup: vi.fn(async () => ({ kind: 'ready' })), loadAgents: () => [saved], saveAgents: vi.fn(async () => { throw new Error('disk'); }) }, showResultNotice: vi.fn() };
    const editor = new Function('host', 'refreshAdminPolicy', `with (host) { ${code}; return agentRosterEdits; }`)(host, refreshAdminPolicy) as AgentRosterEdits;
    const off = { ...saved, allowedTools: ['read'], executePreference: 'deny' as const, builtinToolDefaultsRevision: 1 as const };
    await expect(editor.revokeCommands(off, live, () => true, async () => {}, () => {})).rejects.toThrow('disk');
    editor.requireRecovery(); await expect(editor.save()).rejects.toThrow('disk');
    expect(publish).not.toHaveBeenCalled();
    expect(live.executePreference).toBe('deny');
    expect(live.allowedTools).not.toContain('execute');
    expect(host.showResultNotice).toHaveBeenCalledWith('warning', expect.stringContaining('could not be reloaded'));
  });
  it('a failed roster save and project recovery keep explicit image, transcription and search Off', async () => {
    const statement = source.statements.find(node => ts.isVariableStatement(node)
      && node.declarationList.declarations.some(declaration => declaration.name.getText(source) === 'agentRosterEdits'))!;
    const code = ts.transpileModule(statement.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const off = new AgentConfigBuilder().fromTemplate('contract-analyst').setId('images-off').build();
    const inheriting = new AgentConfigBuilder().fromTemplate('contract-analyst').setId('images-inherit').build();
    const publish = vi.fn(async () => {});
    const live = { ...off, mediaModels: { imageGeneration: 'off' as const }, publicSearch: 'off' as const };
    const saved = { ...off, mediaModels: { transcription: 'off' as const } };
    const saveAgents = vi.fn(async () => { throw new Error('disk'); }).mockResolvedValueOnce(undefined);
    const host = { AgentRosterEdits, overlayRecoveredMemberChoices, narrowImportedTeamMember, portableTeamScope: () => ({ workspaceRoot: process.cwd(), trusted: true }),
      portableTeamRow: () => undefined, teamRosterRevision: 0, rosterPersistence: 'ready', workspaceBinding: { isStale: () => false },
      sessionManager: { getAll: () => [{ config: live }], prepareRosterReplacement: vi.fn(async () => {}), publishStoppedRoster: publish },
      persistence: { loadTeamConfigForStartup: vi.fn(async () => ({ kind: 'ready', document: { members: [off] } })),
        loadAgents: () => [saved, inheriting], saveAgents }, showResultNotice: vi.fn() };
    const editor = new Function('host', 'refreshAdminPolicy', `with (host) { ${code}; return agentRosterEdits; }`)(host, refreshAdminPolicy) as AgentRosterEdits;
    editor.requireRecovery();
    await expect(editor.save()).rejects.toThrow('disk');
    expect(publish).toHaveBeenCalledWith([
      expect.objectContaining({ id: off.id, mediaModels: { imageGeneration: 'off', transcription: 'off' }, publicSearch: 'off' }),
      inheriting,
    ], 'reload');
  });
  it.each(['template', 'allow', 'deny'] as const)('trusted %s saved preference changes only execute beyond a saved read-only cap', async preference => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setAllowedTools(['read']).build();
    delete current.executePreference; delete current.builtinToolDefaultsRevision;
    const desired = { ...current, executePreference: preference }; const h = fixture(current);
    Object.assign(h.payload, { permissionRestoreOnly: true, allowedToolCeiling: ['read'] });
    expect((await h.save(undefined, savedCommandPreference(desired, true), async () => true)).ok).toBe(true);
    expect(h.sessions[0].config.allowedTools).toEqual(preference === 'deny' ? ['read'] : ['execute', 'read']);
    expect(h.sessions[0].config.executePreference).toBe(preference); expect(h.writes[0][0]).toEqual(h.sessions[0].config);
  });
  it('unrecognised declarations cannot acquire the trusted preference exception through permissionRestoreOnly', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setAllowedTools(['read']).build();
    delete current.executePreference; const h = fixture(current);
    Object.assign(h.payload, { permissionRestoreOnly: true, allowedToolCeiling: ['read'], executePreference: 'allow' });
    const forged = { ...current, executePreference: 'allow' as const };
    expect((await h.save(undefined, savedCommandPreference(forged, false))).ok).toBe(true);
    expect(h.sessions[0].config.allowedTools).toEqual(['read']); expect(h.sessions[0].config.executePreference).toBeUndefined();
  });
  it('revalidates the exact source after storage and compensates rather than publishing a stale grant', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setAllowedTools(['read']).build(); delete current.executePreference;
    const h = fixture(current); Object.assign(h.payload, { permissionRestoreOnly: true, allowedToolCeiling: ['read'] });
    const source = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await h.save(undefined, savedCommandPreference({ ...current, executePreference: 'allow' }, true), source)).ok).toBe(false);
    expect(h.sessions[0].config).toBe(current); expect(current.allowedTools).toEqual(['read']); expect(h.persist).toHaveBeenCalledTimes(2);
    expect(h.writes.at(-1)?.[0]).toEqual(current); expect(h.host.sessionManager.restart).not.toHaveBeenCalled();
  });
  function form(h: ReturnType<typeof fixture>) {
    const current = h.sessions[0].config;
    const view: AgentBuilderViewModel = { mode: 'edit', agent: { id: current.id, name: current.name, role: current.role,
      roleKey: 'contract-analyst', roleLabel: current.role, providerId: 'roam', model: 'test-model', systemPrompt: 'Keep instructions',
      skillIds: ['documentation'], playbooks: [], mcpServers: [], savedTools: current.allowedTools, executePreference: current.executePreference },
      roles: [{ id: 'contract-analyst', name: 'Contract Analyst', role: 'custom', systemPrompt: 'Role instructions',
        skillIds: ['documentation'], playbookIds: [], model: 'test-model', providerId: 'roam', commandToolDefaults: { deniedTools: ['delegate'] } },
      { id: 'content-strategist', name: 'Content Strategist', role: 'custom', systemPrompt: 'Write content',
        skillIds: ['documentation'], playbookIds: [], model: 'test-model', providerId: 'roam', commandToolDefaults: { deniedTools: ['delegate'] } }],
      providers: [{ id: 'roam', name: 'Test', models: [{ id: 'test-model', name: 'Test' }] }],
      capabilities: [{ id: 'documentation', name: 'Documentation', category: 'documentation', description: 'Write', requiredTools: ['read', 'write', 'execute'] }],
      mcpServers: [], catalog: { agents: [], skills: [], mcp: [] }, skillLibraryUrl: '' };
    const box = { checked: true, dataset: { capabilityId: 'documentation', capabilityTools: 'read,write,execute' }, closest: () => null };
    const boot = bootWebviewScript(renderAgentBuilderHtml({ cspSource: 'test:' } as never, view), {
      document: { querySelectorAll: selector => selector.includes('data-capability-id') ? [box] : [] },
    });
    for (const [id, value] of Object.entries({ role: 'contract-analyst', name: 'Edited contract agent', provider: 'roam',
      model: 'test-model', systemPrompt: 'Keep instructions', toolProtocol: 'auto' })) {
      if (!boot.elements.has(id)) boot.elements.set(id, { ...boot.elements.get('role')! });
      boot.elements.get(id)!.value = value;
    }
    const change = (id: string) => {
      const target = boot.elements.get(id)!; target.id = id;
      for (const handler of boot.listeners.change ?? []) handler({ target });
    };
    const saveForm = () => {
      for (const handler of boot.listeners.click ?? []) handler({ target: { closest: (selector: string) => selector === '#saveButton' ? {} : null } });
      const message = boot.postedMessages.find((value: any) => value.command === 'save') as { payload: unknown };
      expect(message).toBeDefined(); return { raw: message.payload as Record<string, unknown>, parsed: parseAgentBuilderSavePayload(message.payload, view) };
    };
    return { boot, change, saveForm };
  }
  it.each(['template', 'allow', 'deny'] as const)('rendered Run commands %s -> real webview message -> parser -> actual host -> storage', async preference => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setAllowedTools(['read']).build();
    delete current.executePreference; delete current.builtinToolDefaultsRevision;
    const h = fixture(current); const page = form(h); page.boot.elements.get('executePreference')!.value = preference;
    page.change('executePreference'); const submitted = page.saveForm();
    expect(submitted.parsed?.executePreference).toBe(preference); expect(submitted.raw).not.toHaveProperty('builtinToolDefaultsRevision');
    Object.assign(h.payload, submitted.parsed); expect((await h.save()).ok).toBe(true);
    expect(h.writes[0][0].executePreference).toBe(preference);
    expect(h.sessions[0].config.allowedTools?.includes('execute')).toBe(preference !== 'deny');
  });
  it('untouched legacy form submits no command answer even when its capability checkbox includes execute', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setAllowedTools(['read']).build();
    delete current.executePreference; delete current.builtinToolDefaultsRevision;
    const h = fixture(current); const page = form(h); expect(page.boot.elements.get('executePreference')!.value).toBe('');
    const submitted = page.saveForm(); expect(submitted.raw).not.toHaveProperty('executePreference');
    Object.assign(h.payload, submitted.parsed); expect((await h.save()).ok).toBe(true);
    expect(h.sessions[0].config.executePreference).toBeUndefined(); expect(h.sessions[0].config.allowedTools).not.toContain('execute');
  });
  it('builtin-to-builtin role selection keeps an unchosen command ceiling exactly as the form previews', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setAllowedTools(['read', 'write']).build();
    delete current.executePreference; delete current.builtinToolDefaultsRevision;
    const h = fixture(current); const page = form(h);
    page.boot.elements.get('role')!.value = 'content-strategist'; page.change('role');
    expect(page.boot.elements.get('executePreference')!.value).toBe('');
    const submitted = page.saveForm(); expect(submitted.parsed).toBeDefined();
    expect(submitted.raw).not.toHaveProperty('executePreference');
    Object.assign(h.payload, submitted.parsed); expect((await h.save()).ok).toBe(true);
    expect(h.writes[0][0].allowedTools).not.toContain('execute');
    expect(h.sessions[0].config.executePreference).toBeUndefined();
  });
  it.each(['native-default', undefined] as const)('moving legacy Codex %s to another connection preserves effective command authority without inventing consent', async toolCeiling => {
    for (const backend of ['claude', 'openai-compat']) {
      const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setProviderById('codex').build();
      Object.assign(current, { backend: 'codex', toolCeiling, allowedTools: [] });
      delete current.executePreference; delete current.builtinToolDefaultsRevision;
      const h = fixture(current, backend);
      expect((await h.save()).ok).toBe(true);
      expect(h.writes[0][0].allowedTools).toContain('execute');
      expect(h.sessions[0].config.executePreference).toBeUndefined();
    }
  });
  it('the rendered preview names template-supplied commands and the Off control rather than unticking a skill', () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setAllowedTools(['read']).build();
    delete current.executePreference; const page = form(fixture(current));
    page.boot.elements.get('executePreference')!.value = 'template'; page.change('executePreference');
    expect(page.boot.elements.get('toolWidening')!.textContent)
      .toBe('Saving also lets this agent run commands. To prevent this, set Run commands to Off.');
    page.boot.elements.get('executePreference')!.value = 'deny'; page.change('executePreference');
    expect(page.boot.elements.get('toolWidening')).toMatchObject({ hidden: true, textContent: '' });
  });
  it('a roster replacement during catalog loading refuses the original form even with the same agent ID', async () => {
    const h = fixture(new AgentConfigBuilder().fromTemplate('contract-analyst').build());
    h.host.loadMarketplaceCatalog = async () => { h.sessions[0].config = structuredClone(h.sessions[0].config); return { skills: [] }; };
    expect((await h.save()).ok).toBe(false); expect(h.persist).not.toHaveBeenCalled();
  });
  it.each(['template', 'allow', 'deny'] as const)('explicit %s intent reaches the actual host save, not just a helper', async preference => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setAllowedTools(['read']).build();
    delete current.executePreference; delete current.builtinToolDefaultsRevision;
    const h = fixture(current); h.payload.executePreference = preference;
    expect((await h.save()).ok).toBe(true);
    expect(h.sessions[0].config.executePreference).toBe(preference);
    expect(h.sessions[0].config.allowedTools?.includes('execute')).toBe(preference !== 'deny');
    expect(h.writes[0][0]).toEqual(h.sessions[0].config);
    expect(h.host.sessionManager.prepareToolRevocation).not.toHaveBeenCalled(); // No execute existed to narrow.
  });
  it('failed explicit Off keeps the live narrow choice and permits an untouched reopened form to persist Off', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').build(); const h = fixture(current);
    h.payload.executePreference = 'deny'; h.persist.mockRejectedValueOnce(new Error('disk failed'));
    const failed = await h.save(); expect(failed.ok).toBe(false); expect(failed.message).toContain('it could not be saved yet');
    expect(current.allowedTools).not.toContain('execute'); expect(current.executePreference).toBe('deny');
    expect(h.host.agentRosterEdits.admissionAllowed).toBe(true);
    await expect(h.host.agentRosterEdits.replace(h.host.agentRosterEdits.capture(), async () => {})).resolves.toBeUndefined();
    expect(h.host.sessionManager.configEdited).not.toHaveBeenCalled();
    delete h.payload.executePreference; // A reopened Builder still displays the live Off choice without a new choice.
    expect((await h.save()).ok).toBe(true); expect(h.host.agentRosterEdits.admissionAllowed).toBe(true);
    expect(h.writes.at(-1)?.[0].executePreference).toBe('deny');
  });
  it('failed explicit On never grants execute to the running record', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setExecutePreference('deny').build();
    const h = fixture(current); h.payload.executePreference = 'allow'; h.persist.mockRejectedValueOnce(new Error('grant failed'));
    await expect(h.save()).rejects.toThrow('grant failed'); expect(current.allowedTools).not.toContain('execute');
    expect(current.executePreference).toBe('deny'); expect(h.host.sessionManager.configEdited).not.toHaveBeenCalled();
  });
  it('an Off save interrupted by shutdown retains only the narrow live choice, not the rest of the stale form', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').build(); const name = current.name;
    const h = fixture(current); h.payload.executePreference = 'deny';
    h.persist.mockImplementationOnce(async () => { h.host.hostShutdown.started = true; });
    expect((await h.save()).ok).toBe(false); expect(current.name).toBe(name); expect(current.executePreference).toBe('deny');
    expect(h.host.agentRosterEdits.admissionAllowed).toBe(true); expect(h.host.sessionManager.configEdited).not.toHaveBeenCalled();
    expect(h.persist).toHaveBeenCalledTimes(2);
  });
  it('refuses explicit Off on native Codex before mutating or saving anything', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setProviderById('codex').build();
    current.backend = 'codex'; current.toolCeiling = 'native-default'; current.allowedTools = [];
    const before = structuredClone(current); const h = fixture(current, 'codex'); h.payload.executePreference = 'deny';
    expect((await h.save()).ok).toBe(false); expect(current).toEqual(before); expect(h.persist).not.toHaveBeenCalled();
    expect(h.host.sessionManager.prepareToolRevocation).not.toHaveBeenCalled();
  });
  it.each(['custom', 'contract-analyst'])('host rejects forged command preference for %s', async roleKey => {
    const h = fixture(); h.payload.roleKey = roleKey; h.payload.customRole = 'Custom';
    h.payload.executePreference = (roleKey === 'custom' ? 'template' : 'already-approved') as never;
    expect((await h.save()).ok).toBe(false); expect(h.persist).not.toHaveBeenCalled();
  });
  it('the actual host roster lane waits for startup and uses live members, roster revision and workspace binding', async () => {
    const statement = source.statements.find(node => ts.isVariableStatement(node)
      && node.declarationList.declarations.some(declaration => declaration.name.getText(source) === 'agentRosterEdits'));
    if (!statement) throw new Error('Missing actual roster editor binding');
    const code = ts.transpileModule(statement.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const member = new AgentConfigBuilder().fromTemplate('contract-analyst').build();
    const host = { AgentRosterEdits, overlayRecoveredMemberChoices, teamRosterRevision: 0, sessionManager: { getAll: () => [{ config: member }] },
      rosterPersistence: 'loading', workspaceBinding: { isStale: () => false }, persistence: { saveAgents: vi.fn(async () => {}) } };
    const editor: AgentRosterEdits = new Function('host', 'refreshAdminPolicy', `with (host) { ${code}; return agentRosterEdits; }`)(host, refreshAdminPolicy);
    const saveRoster = new Function('agentRosterEdits', `${declaration('saveRoster')}; return saveRoster;`)(editor) as () => Promise<void>;
    await expect(saveRoster()).rejects.toThrow('The team has not finished loading.');
    expect(host.persistence.saveAgents).not.toHaveBeenCalled();
    host.rosterPersistence = 'ready';
    await saveRoster();
    expect(host.persistence.saveAgents).toHaveBeenCalledExactlyOnceWith([member]);
    const current = editor.capture(); host.teamRosterRevision++; expect(current()).toBe(false);
    host.workspaceBinding.isStale = () => true;
    await expect(editor.save()).rejects.toThrow('workspace changed'); expect(host.persistence.saveAgents).toHaveBeenCalledTimes(1);
  });
  it.each(['template', 'allow', 'deny', undefined] as const)('ordinary name/model/prompt/skill edits preserve command preference %s', async preference => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setId('contract').build();
    if (preference) Object.assign(current, new AgentConfigBuilder().fromTemplate('contract-analyst').setExecutePreference(preference).setId(current.id).build());
    else { delete current.executePreference; delete current.builtinToolDefaultsRevision; current.allowedTools = ['read']; }
    const before = structuredClone(current); const h = fixture(current);
    h.persist.mockImplementationOnce(async rows => {
      expect(h.sessions[0].config).toBe(current); expect(current).toEqual(before);
      expect(h.host.sessionManager.configEdited).not.toHaveBeenCalled(); h.writes.push(structuredClone(rows));
    });
    expect((await h.save()).ok).toBe(true);
    expect(h.sessions[0].config).toMatchObject({ name: h.payload.name, model: 'test-model', systemPrompt: h.payload.systemPrompt });
    expect(h.sessions[0].config.executePreference).toBe(preference);
    expect(h.sessions[0].config.allowedTools?.includes('execute')).toBe(preference === 'template' || preference === 'allow');
    expect(h.writes[0][0]).toEqual(h.sessions[0].config); expect(current).toEqual(before);
    expect(h.host.sessionManager.configEdited).toHaveBeenCalledExactlyOnceWith(current.id, { backendKindChanged: false, executionChanged: true, modelOnly: false });
    if (preference === 'deny') expect(h.host.sessionManager.prepareToolRevocation).not.toHaveBeenCalled();
  });
  it('the actual host recovery port reads the source but publishes the saved local roster', async () => {
    const statement = source.statements.find(node => ts.isVariableStatement(node)
      && node.declarationList.declarations.some(declaration => declaration.name.getText(source) === 'agentRosterEdits'))!;
    const code = ts.transpileModule(statement.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const actual = new AgentConfigBuilder().fromTemplate('contract-analyst').setId('on-disk').build();
    const saved = new AgentConfigBuilder().fromTemplate('contract-analyst').setId('saved-local').build();
    const read = vi.fn(async () => ({ kind: 'ready', document: { members: [actual] } })); const publish = vi.fn(async () => {});
    const host = { AgentRosterEdits, overlayRecoveredMemberChoices, narrowImportedTeamMember, portableTeamScope: () => ({ workspaceRoot: process.cwd(), trusted: true }),
      portableTeamRow: () => undefined, teamRosterRevision: 0, rosterPersistence: 'ready', workspaceBinding: { isStale: () => false },
      sessionManager: { getAll: () => [], prepareRosterReplacement: vi.fn(async () => {}), publishStoppedRoster: publish },
      persistence: { loadTeamConfigForStartup: read, loadAgents: () => [saved], saveAgents: vi.fn(async () => {}) }, showResultNotice: vi.fn() };
    const editor = new Function('host', 'refreshAdminPolicy', `with (host) { ${code}; return agentRosterEdits; }`)(host, refreshAdminPolicy) as AgentRosterEdits;
    editor.requireRecovery(); await editor.save();
    expect(read).toHaveBeenCalledOnce(); expect(publish).toHaveBeenCalledWith([saved], 'reload');
    expect(editor.admissionAllowed).toBe(true);
    expect(host.showResultNotice).toHaveBeenCalledWith('warning', expect.stringContaining('restored your saved team'));
  });
  it('failed persistence cannot mutate or restart the active agent', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').build(); const before = structuredClone(current);
    const h = fixture(current); h.persist.mockRejectedValueOnce(new Error('disk failure'));
    await expect(h.save()).rejects.toThrow('disk failure'); expect(current).toEqual(before);
    expect(h.sessions[0].config).toBe(current); expect(h.host.sessionManager.configEdited).not.toHaveBeenCalled();
  });
  it('a new builtin has the template command default in storage before its creation event', async () => {
    const h = fixture(); h.host.sessionManager.create.mockImplementationOnce(config => {
      expect(h.writes[0][0]).toEqual(config); expect(config.allowedTools).toContain('execute');
      expect(config.executePreference).toBe('template');
    });
    expect((await h.save()).ok).toBe(true); expect(h.host.sessionManager.create).toHaveBeenCalledOnce();
  });
  it('does not create a new agent after failed storage or a removed edit target', async () => {
    const h = fixture(); h.persist.mockRejectedValueOnce(new Error('disk failure'));
    await expect(h.save()).rejects.toThrow('disk failure'); expect(h.host.sessionManager.create).not.toHaveBeenCalled();
    h.payload.id = 'gone'; expect((await h.save()).ok).toBe(false); expect(h.persist).toHaveBeenCalledTimes(1);
  });
  it('an unrelated roster mutation during save refuses the stale edit and repairs storage from the actual roster', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').build(); const h = fixture(current);
    h.persist.mockImplementationOnce(async rows => { h.writes.push(structuredClone(rows)); current.name = 'newer edit'; });
    expect((await h.save()).ok).toBe(false); expect(h.sessions[0].config).toBe(current); expect(current.name).toBe('newer edit');
    expect(h.writes.at(-1)?.[0].name).toBe('newer edit'); expect(h.host.sessionManager.configEdited).not.toHaveBeenCalled();
  });
  it.each(['native-default', undefined, 'bounded'] as const)('actual save preserves Codex %s rather than guessing from the new literal list', async toolCeiling => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setProviderById('codex').build();
    Object.assign(current, { backend: 'codex', allowedTools: [], toolCeiling });
    delete current.executePreference; delete current.builtinToolDefaultsRevision;
    const h = fixture(current, 'codex'); expect((await h.save()).ok).toBe(true);
    expect(h.sessions[0].config.toolCeiling).toBe(toolCeiling === 'bounded' ? 'bounded' : 'native-default');
    expect(h.writes[0][0].toolCeiling).toBe(h.sessions[0].config.toolCeiling);
    expect(h.sessions[0].config.executePreference).toBeUndefined();
  });
  it('does not claim a disabled command capability on a Codex route that cannot enforce it', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setExecutePreference('deny').build();
    const h = fixture(current, 'codex'); const result = await h.save();
    expect(result.ok).toBe(false); expect(result.message).toContain('cannot disable native commands');
    expect(h.persist).not.toHaveBeenCalled(); expect(h.host.sessionManager.configEdited).not.toHaveBeenCalled();
  });
  it('does not publish or restart an agent after host shutdown begins during storage', async () => {
    const h = fixture(new AgentConfigBuilder().fromTemplate('contract-analyst').build());
    const before = h.sessions[0].config;
    h.persist.mockImplementationOnce(async () => { h.host.hostShutdown.started = true; });
    expect((await h.save()).ok).toBe(false); expect(h.sessions[0].config).toBe(before);
    expect(h.host.sessionManager.configEdited).not.toHaveBeenCalled(); expect(h.persist).toHaveBeenCalledTimes(2);
  });
  it('restoring reviewed permissions also stages changes and leaves every active setting unchanged after storage failure', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setAllowedTools(['read']).build();
    current.modelParams = { temperature: 0.2 }; const before = structuredClone(current); const h = fixture(current);
    Object.assign(h.payload, { permissionRestoreOnly: true, allowedToolCeiling: ['read', 'write'] });
    h.persist.mockRejectedValueOnce(new Error('failed restore write'));
    await expect(h.save()).rejects.toThrow('failed restore write');
    expect(current).toEqual(before); expect(h.sessions[0].config).toBe(current); expect(h.host.sessionManager.restart).not.toHaveBeenCalled();
  });
  it('reviewed empty Codex permissions are persisted as bounded before publication, never temporarily native-default', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setProviderById('codex').setAllowedTools(['read']).build();
    const h = fixture(current, 'codex'); Object.assign(h.payload, { permissionRestoreOnly: true, allowedToolCeiling: [] });
    expect((await h.save()).ok).toBe(true);
    expect(h.sessions[0].config).toMatchObject({ allowedTools: [], toolCeiling: 'bounded', codexPermissionProfile: 'approve-for-me' });
    expect(h.writes[0][0]).toEqual(h.sessions[0].config);
  });
  it('a delayed old permission-review scope cannot target a replacement team with the same agent ID', async () => {
    const h = fixture(new AgentConfigBuilder().fromTemplate('contract-analyst').build()); h.payload.permissionRestoreOnly = true;
    expect((await h.save(() => false)).ok).toBe(false); expect(h.persist).not.toHaveBeenCalled();
    expect(h.host.sessionManager.restart).not.toHaveBeenCalled();
  });
  it('rechecks the original permission-review scope after storage rather than publishing a late grant', async () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setAllowedTools(['read']).build();
    const h = fixture(current); h.payload.permissionRestoreOnly = true; let valid = true;
    h.persist.mockImplementationOnce(async () => { valid = false; });
    expect((await h.save(() => valid)).ok).toBe(false); expect(h.sessions[0].config).toBe(current);
    expect(current.allowedTools).toEqual(['read']); expect(h.persist).toHaveBeenCalledTimes(2);
  });
});

function modelMember(name: string, modelOrigin?: AgentConfig['modelOrigin'], connectionId = 'roam') {
  const config = new AgentConfigBuilder('pm').fromTemplate('pm').setName(name).setModel('claude-opus-5-5').build();
  return { id: config.id, config: { ...config, modelOrigin, route: routeForConnectionId(connectionId, config.model) } };
}

function modelOfferFixture(sessions: ReturnType<typeof modelMember>[], options: {
  manager?: SessionManager; beforePersist?: () => Promise<void>;
} = {}) {
  const writes: AgentConfig[][] = [];
  const keys = new Set<string>();
  const notifications = vi.fn(async (_message: string, _action?: string) => undefined as string | undefined);
  const showResultNotice = vi.fn();
  const getAll = () => options.manager?.getAll() ?? sessions;
  const agentRosterEdits = new AgentRosterEdits({ members: () => getAll().map(row => row.config), revision: () => 0,
    currentWorkspace: () => true, persist: async rows => { await options.beforePersist?.(); writes.push(rows); } });
  const sessionManager = { getAll, get: (id: string) => getAll().find(row => row.id === id), configEdited: vi.fn(async () => {}) };
  const { startModel, offerModels } = new Function('host', `with (host) {
    ${['markMemberModelNotices', 'notifyDefaultModelChanged', 'offerListedMemberModels', 'showMemberModelOffer',
      'saveMemberModel', 'refreshMemberModelForStart'].map(name => declaration(name)).join('\n')}
    return { startModel: refreshMemberModelForStart, offerModels: offerListedMemberModels };
  }`)({ memberModelUpdate, withRouteModel, agentRosterEdits, sessionManager, rosterPersistence: 'ready',
    liveModelsForMember: async () => [{ id: 'claude-opus-5-6', name: 'Opus 5.6' }],
    hostShutdown: { started: false }, workspaceBinding: { isStale: () => false }, effectiveConnectionRegistry: {},
    connectionProfile: () => ({ presentation: { displayName: 'Roam' } }),
    getPricing: () => ({ priceInfoFor: () => ({ price: { input: 4, output: 20 } }) }),
    openMemberModelOffers: new WeakMap(), memberModelNoticeKeys: new WeakMap(),
    rootWorkspaceState: { get: () => [...keys], update: async (_: string, next: string[]) => {
      next.forEach(key => keys.add(key));
    } },
    vscode: { window: { showInformationMessage: notifications } }, showResultNotice, teamViewProvider: undefined, chatViewProvider: undefined,
  }) as { startModel(config: AgentConfig, current: () => boolean): Promise<void>; offerModels(connectionId: string): Promise<void> };
  return { startModel, offerModels, notifications, showResultNotice, writes, configEdited: sessionManager.configEdited };
}

function modelStartFixture(sessions: ReturnType<typeof modelMember>[], beforePersist?: () => Promise<void>) {
  const launched = new Map<string, AgentConfig>();
  const manager = new SessionManager(8, new MessageBus(), {
    createBackend: config => { launched.set(config.id, config); return new FakeWorker(config); },
    resolveEnv: async () => ({}),
    prepareDefaultModelForStart: (config, isCurrent) => fixture.startModel(config, isCurrent),
  });
  const fixture = modelOfferFixture(sessions, { manager, beforePersist });
  for (const { config } of sessions) manager.create(config);
  return { ...fixture, manager, launched, start: () => Promise.all(sessions.map(({ id }) => manager.start(id, { pin: 'take' }))) };
}

it.each([false, true])('moves four simultaneous starts to the same default (slow roster writes: %s)', async slow => {
  const defaults = Array.from({ length: 4 }, (_, index) => modelMember(`Default ${index + 1}`, 'default'));
  const h = modelStartFixture(defaults, slow ? () => new Promise(resolve => setTimeout(resolve, 20)) : undefined);
  try {
    await h.start();
    for (const { id } of defaults) {
      expect(h.launched.get(id)).toMatchObject({ model: 'claude-opus-5-6', route: { modelId: 'claude-opus-5-6' }, modelOrigin: 'default' });
      expect(h.writes.at(-1)?.find(config => config.id === id)).toMatchObject({ model: 'claude-opus-5-6', route: { modelId: 'claude-opus-5-6' }, modelOrigin: 'default' });
    }
    expect(h.writes).toHaveLength(4);
    expect(h.notifications).toHaveBeenCalledExactlyOnceWith('Roam now uses claude-opus-5-6 ($4/$20 per 1M input/output tokens) for members following that default.');
  } finally { h.manager.dispose(); }
});

it('keeps a chosen model and a model without origin during a shared start', async () => {
  const following = modelMember('Following', 'default');
  const chosen = modelMember('Pinned', 'chosen');
  const legacy = modelMember('Legacy');
  const h = modelStartFixture([following, chosen, legacy]);
  try {
    await h.start();
    expect(h.launched.get(following.id)?.model).toBe('claude-opus-5-6');
    expect(h.writes).toHaveLength(1);
    for (const member of [chosen, legacy]) {
      const preserved = { model: 'claude-opus-5-5', route: { modelId: 'claude-opus-5-5' }, modelOrigin: member.config.modelOrigin };
      expect(h.launched.get(member.id)).toMatchObject(preserved);
      expect(h.writes[0].find(config => config.id === member.id)).toMatchObject(preserved);
    }
  } finally { h.manager.dispose(); }
});

it('keeps an edit, a removal and a new arrival during another member’s queued model write', async () => {
  const first = modelMember('First', 'default');
  const edited = modelMember('Edited', 'default');
  const removed = modelMember('Removed', 'default');
  const newcomer = modelMember('New arrival', 'chosen');
  const other = modelMember('Other', 'default');
  let finishWrite!: () => void;
  const pendingWrite = new Promise<void>(resolve => { finishWrite = resolve; });
  const beforePersist = vi.fn(async () => {}).mockReturnValueOnce(pendingWrite);
  const h = modelStartFixture([first, edited, removed, other], beforePersist);
  const started = h.start();
  try {
    await vi.waitFor(() => expect(beforePersist).toHaveBeenCalledOnce());
    h.manager.get(edited.id)!.config.name = 'Edited during the write';
    await h.manager.remove(removed.id);
    const added = structuredClone(h.manager.create(newcomer.config).config);
    finishWrite();
    await started;
    expect(h.manager.get(edited.id)?.config).toMatchObject({ name: 'Edited during the write', model: 'claude-opus-5-5' });
    expect(h.manager.get(removed.id)).toBeUndefined();
    expect(h.launched.has(removed.id)).toBe(false);
    expect(h.launched.get(first.id)?.model).toBe('claude-opus-5-5');
    expect(h.launched.get(other.id)?.model).toBe('claude-opus-5-6');
    const saved = h.writes.at(-1)!;
    expect(saved.find(config => config.id === edited.id)).toMatchObject({ name: 'Edited during the write', model: 'claude-opus-5-5' });
    expect(saved.find(config => config.id === removed.id)).toBeUndefined();
    expect(saved.find(config => config.id === newcomer.id)).toEqual(added);
    expect(saved.find(config => config.id === first.id)?.model).toBe('claude-opus-5-5');
    expect(saved.find(config => config.id === other.id)?.model).toBe('claude-opus-5-6');
  } finally {
    finishWrite();
    await started;
    h.manager.dispose();
  }
});

it('upgrades only default members at start and offers one explicit switch to a single legacy member', async () => {
  const first = modelMember('First', 'default');
  const second = modelMember('Second', 'default');
  const legacy = modelMember('Legacy');
  const sessions = [first, second, legacy];
  const { startModel, notifications, writes } = modelOfferFixture(sessions);
  await startModel(first.config, () => false);
  expect(writes).toHaveLength(0);
  await startModel(first.config, () => true);
  await startModel(second.config, () => true);
  expect(sessions.slice(0, 2).map(row => row.config.model)).toEqual(['claude-opus-5-6', 'claude-opus-5-6']);
  expect(notifications).toHaveBeenCalledExactlyOnceWith('Roam now uses claude-opus-5-6 ($4/$20 per 1M input/output tokens) for members following that default.');
  await startModel(legacy.config, () => true);
  await startModel(legacy.config, () => true);
  expect(legacy.config.model).toBe('claude-opus-5-5');
  expect(notifications).toHaveBeenLastCalledWith('Opus 5.6 is available. Legacy uses claude-opus-5-5.', 'Switch to claude-opus-5-6');
  expect(notifications).toHaveBeenCalledTimes(2);
  expect(writes).toHaveLength(2);
  const pinned = modelMember('Pinned', 'chosen');
  sessions.push(pinned);
  notifications.mockResolvedValueOnce('Switch to claude-opus-5-6');
  await startModel(pinned.config, () => true);
  await vi.waitFor(() => expect(pinned.config).toMatchObject({
    model: 'claude-opus-5-6', modelOrigin: 'chosen', route: { modelId: 'claude-opus-5-6' },
  }));
  expect(writes).toHaveLength(3);
});

it('groups ten members into one offer and switches only the unchanged members named in it', async () => {
  const offered = Array.from({ length: 10 }, (_, i) => modelMember(`Member ${i + 1}`, i % 2 ? 'chosen' : undefined));
  const otherConnection = modelMember('Other provider', 'chosen', 'unode');
  const sessions = [...offered, otherConnection];
  const { startModel, offerModels, notifications, showResultNotice, writes, configEdited } = modelOfferFixture(sessions);
  let respond!: (choice: string) => void;
  notifications.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
  await Promise.all([startModel(offered[0].config, () => true), offerModels('roam')]);
  const names = offered.map(row => row.config.name).join(', ');
  expect(notifications).toHaveBeenCalledExactlyOnceWith(`Opus 5.6 is available. 10 members use an earlier version.\n${names}`,
    'Switch these members');
  expect(writes).toHaveLength(0);

  // In-place and replacement edits both invalidate the member's snapshot. A late arrival was never named.
  offered[0].config.name = 'Renamed';
  offered[1].config = { ...offered[1].config, systemPrompt: 'Changed while the notice was open' };
  const newcomer = modelMember('New member', 'chosen');
  sessions.push(newcomer);
  await offerModels('roam');
  expect(notifications).toHaveBeenCalledTimes(1);
  respond('Switch these members');
  await vi.waitFor(() => expect(showResultNotice).toHaveBeenCalledExactlyOnceWith('information', 'Some members could not be switched. Open Agent Builder to check their models.'));
  expect(writes).toHaveLength(8);
  expect(configEdited).toHaveBeenCalledTimes(8);
  for (const row of offered.slice(2)) expect(row.config).toMatchObject({ model: 'claude-opus-5-6', modelOrigin: 'chosen', route: { modelId: 'claude-opus-5-6' } });
  for (const row of [...offered.slice(0, 2), otherConnection, newcomer]) expect(row.config.model).toBe('claude-opus-5-5');

  await offerModels('roam');
  expect(notifications).toHaveBeenLastCalledWith('Opus 5.6 is available. New member uses claude-opus-5-5.', 'Switch to claude-opus-5-6');
  expect(notifications).toHaveBeenCalledTimes(2);
});

describe('v0.9.102 G1: a Builder save carries the agent own tools through the skill change (design 3.3, Owner 2026-11-10)', () => {
  // The form harness of the describe above at its smallest: the real rendered script, the real parser, the real host.
  function page(h: ReturnType<typeof fixture>, initialSkillIds: string[], boxTools = 'read,write,search,message') {
    const current = h.sessions[0].config;
    const view: AgentBuilderViewModel = { mode: 'edit', agent: { id: current.id, name: current.name, role: current.role,
      roleKey: 'contract-analyst', roleLabel: current.role, providerId: 'roam', model: 'test-model', systemPrompt: 'Keep instructions',
      skillIds: initialSkillIds, playbooks: [], mcpServers: [], savedTools: current.allowedTools, executePreference: current.executePreference },
      roles: [{ id: 'contract-analyst', name: 'Contract Analyst', role: 'custom', systemPrompt: 'Role instructions',
        skillIds: ['documentation'], playbookIds: [], model: 'test-model', providerId: 'roam', commandToolDefaults: { deniedTools: ['delegate'] } }],
      providers: [{ id: 'roam', name: 'Test', models: [{ id: 'test-model', name: 'Test' }] }],
      capabilities: [{ id: 'documentation', name: 'Documentation', category: 'documentation', description: 'Write', requiredTools: boxTools.split(',') }],
      mcpServers: [], catalog: { agents: [], skills: [], mcp: [] }, skillLibraryUrl: '' };
    const box: any = { checked: true, dataset: { capabilityId: 'documentation', capabilityName: 'Documentation', capabilityTools: boxTools } };
    box.closest = (selector: string) => selector === '[data-capability-id]' ? box : null;
    const boot = bootWebviewScript(renderAgentBuilderHtml({ cspSource: 'test:' } as never, view), {
      document: { querySelectorAll: (selector: string) => selector.includes('data-capability-id') ? [box] : [] },
    });
    for (const [id, value] of Object.entries({ role: 'contract-analyst', name: 'Renamed agent', provider: 'roam',
      model: 'test-model', systemPrompt: 'Keep instructions', toolProtocol: 'auto' })) {
      if (!boot.elements.has(id)) boot.elements.set(id, { ...boot.elements.get('role')! });
      boot.elements.get(id)!.value = value;
    }
    const save = async () => {
      for (const handler of boot.listeners.click ?? []) handler({ target: { closest: (selector: string) => selector === '#saveButton' ? {} : null } });
      const message = boot.postedMessages.find((value: any) => value.command === 'save') as { payload: unknown };
      Object.assign(h.payload, parseAgentBuilderSavePayload(message.payload, view)); return h.save();
    };
    // The person ticks (or leaves ticked) the capability box: the form recomputes its notice.
    for (const handler of boot.listeners.change ?? []) handler({ target: box });
    return { notice: () => boot.elements.get('toolWidening')!, save };
  }
  function narrowed(skills: string[]) {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').setExecutePreference('deny').build();
    current.skills = skills.map(id => SKILL_LIBRARY[id]); current.allowedTools = ['message', 'read', 'search'];
    return current;
  }

  it('a rename with the same skills keeps a narrowed agent without Write files, and the form promises nothing', async () => {
    const h = fixture(narrowed(['documentation'])); const form = page(h, ['documentation']);
    expect(form.notice().hidden).toBe(true);
    expect((await form.save()).ok).toBe(true);
    expect(h.writes[0][0].allowedTools).toEqual(['message', 'read', 'search']);
    expect(h.sessions[0].config.allowedTools).toEqual(['message', 'read', 'search']);
    expect(h.sessions[0].config.name).toBe('Renamed agent');
  });

  it('a capability ticked in this save gives its tools back, and the form names them before Save (the Open in Agent Builder recovery)', async () => {
    const h = fixture(narrowed([])); const form = page(h, []);
    expect(form.notice().hidden).toBe(false);
    expect(form.notice().textContent).toBe('Saving also lets this agent write files. To prevent this, untick “Documentation”.');
    expect((await form.save()).ok).toBe(true);
    expect(h.sessions[0].config.allowedTools).toEqual(['message', 'read', 'search', 'write']);
    expect(h.sessions[0].config.executePreference).toBe('deny');
  });

  it('unticking a skill takes away only what it alone gave; a tool the agent holds on its own stays', () => {
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').build();
    delete current.roleTemplateKey; delete current.executePreference; delete current.builtinToolDefaultsRevision;
    current.skills = [SKILL_LIBRARY.testing, SKILL_LIBRARY.documentation];
    current.allowedTools = ['delegate', 'execute', 'message', 'read', 'search'];
    const edit = agentBuilderTools({ roleKey: 'custom', current, skills: [SKILL_LIBRARY.documentation], backend: 'openai-compat' });
    // execute came only from Testing; delegate came from no skill; write was never held and Documentation was not ticked now.
    expect(edit.allowedTools).toEqual(['delegate', 'message', 'read', 'search']);
  });

  it('a skill ticked now adds even a tool an older skill could have given; Off and role denials still apply last', () => {
    const current = narrowed(['documentation']);
    const edit = agentBuilderTools({ roleKey: 'contract-analyst', current,
      skills: [SKILL_LIBRARY.documentation, SKILL_LIBRARY.testing, SKILL_LIBRARY['project-management']], backend: 'openai-compat' });
    expect(edit.allowedTools).toContain('write');
    expect(edit.allowedTools).not.toContain('execute');
    expect(edit.allowedTools).not.toContain('delegate');
    expect(edit.executePreference).toBe('deny');
  });

  it('an agent with no list of its own and a native Codex agent are still derived from the ticked skills', () => {
    const unlisted = new AgentConfigBuilder().fromTemplate('contract-analyst').build(); delete unlisted.allowedTools;
    expect(builderCarriesInstanceTools(unlisted)).toBe(false);
    expect(agentBuilderTools({ roleKey: 'contract-analyst', current: unlisted, skills: [SKILL_LIBRARY.documentation], backend: 'openai-compat' })
      .allowedTools).toContain('write');
    const native = new AgentConfigBuilder().fromTemplate('contract-analyst').setProviderById('codex').build();
    Object.assign(native, { backend: 'codex', allowedTools: [], toolCeiling: 'native-default' });
    expect(builderCarriesInstanceTools(native)).toBe(false);
    expect(builderCarriesInstanceTools(narrowed(['documentation']))).toBe(true);
  });
});

describe('a typed Custom role survives Builder save, the team file, startup and a team switch (v0.9.100)', () => {
  const TEAM = '/workspace/.unode/team.json';
  const view: AgentBuilderViewModel = { mode: 'create',
    roles: [{ id: 'contract-analyst', name: 'Contract Analyst', role: 'custom', systemPrompt: 'Role instructions',
      skillIds: ['documentation'], playbookIds: [], model: 'test-model', providerId: 'roam', commandToolDefaults: { deniedTools: ['delegate'] } }],
    providers: [{ id: 'roam', name: 'Test', models: [{ id: 'test-model', name: 'Test' }] }],
    capabilities: [{ id: 'documentation', name: 'Documentation', category: 'documentation', description: 'Write', requiredTools: ['read', 'write'] }],
    mcpServers: [], catalog: { agents: [], skills: [], mcp: [] }, skillLibraryUrl: '' };
  const role = (bytes: Uint8Array | undefined, index = 0) => JSON.parse(Buffer.from(bytes!).toString('utf8')).members[index].role;
  // Other adjustments (a project file narrows tools) are not this slice's business; no notice may be about the role.
  const roleNotices = () => vi.mocked(vscode.window.showWarningMessage).mock.calls.flat().filter(text => String(text).includes('.role'));

  /** The real Builder parse, then the actual extension save handler with the real connection registry. */
  async function builderSave(customRole: string): Promise<AgentConfig[]> {
    const parsed = parseAgentBuilderSavePayload({ name: 'Integrator', roleKey: 'custom', customRole, providerId: 'roam',
      model: 'test-model', systemPrompt: 'Integrate the systems.', skillIds: ['documentation'], playbooks: [], mcpServers: [] }, view);
    expect(parsed).toBeDefined();
    const h = fixture();
    Object.assign(h.host, { effectiveConnectionRegistry: BUILTIN_CONNECTION_REGISTRY, routeForConnectionId,
      providerRefForConnectionId, connectionIdForProviderId });
    Object.assign(h.payload, parsed);
    expect(await h.save()).toMatchObject({ ok: true });
    return h.writes.at(-1)!;
  }

  it.each<[string, string]>([
    ['System Integrator', 'System Integrator'],
    ['  Image and Video Editor\u0000', 'Image and Video Editor'],
    ['图像编辑', '图像编辑'],
    // R1: the cut ends on a space; Builder must save the value the file keeps.
    [`${'a'.repeat(79)} b`, 'a'.repeat(79)],
  ])('Builder %j -> team file -> startup -> switch away and back keeps %j', async (typed, expected) => {
    disk.files.clear(); vi.mocked(vscode.window.showWarningMessage).mockClear();
    const members = await builderSave(typed);
    expect(members).toHaveLength(1); expect(members[0].role).toBe(expected);
    const values = new Map<string, unknown>();
    const persistence = new PersistenceManager({ workspaceState: {
      get: (key: string, fallback: unknown) => values.has(key) ? values.get(key) : fallback,
      keys: () => [...values.keys()], update: async (key: string, value: unknown) => {
        if (value === undefined) values.delete(key);
        else values.set(key, JSON.parse(JSON.stringify(value)));
      },
    }, globalStorageUri: { fsPath: '/global' } } as never, undefined, () => '/workspace');
    await persistence.saveAgents(members);
    await persistence.saveTeamConfig({ version: '1.0', members, mcpServers: [], workflows: [] });
    const written = disk.files.get(TEAM);
    expect(role(written)).toBe(expected);

    // Startup reads it as the team (not ignored), with nothing to adjust, and does not write it back.
    const writesBeforeRead = vi.mocked(vscode.workspace.fs.writeFile).mock.calls.length;
    const startup = await persistence.loadTeamConfigForStartup();
    expect(startup).toMatchObject({ kind: 'ready', document: { members: [expect.objectContaining({ id: members[0].id, role: expected })] } });
    expect(startup.kind === 'ready' ? startup.document?.validationWarnings?.filter(warning => warning.includes('.role')) : undefined).toEqual([]);
    expect(roleNotices()).toEqual([]);
    expect(vi.mocked(vscode.workspace.fs.writeFile).mock.calls.length).toBe(writesBeforeRead);
    expect(disk.files.get(TEAM)).toBe(written);

    // Save it to the project library, switch to another team, and load it back.
    await persistence.saveTeamToLibrary({ scope: 'workspace', slug: 'integrators' }, 'Integrators', members);
    let live: AgentConfig[] = members;
    const ops = { currentMembers: () => live, assertCurrent: () => {}, snapshotOutgoing: vi.fn(async () => true),
      stopAndPrepare: async () => {}, publish: async (next: AgentConfig[]) => { live = next; } };
    const other: TeamFileDocument = { version: '1.0', mcpServers: [], workflows: [],
      members: [new AgentConfigBuilder().fromTemplate('contract-analyst').setId('other').build()] };
    await expect(persistence.replaceSavedTeam(other, ops)).resolves.toBe(true);
    expect(live.map(member => member.id)).toEqual(['other']);
    expect(ops.snapshotOutgoing).toHaveBeenCalledWith(expect.objectContaining({ members: [expect.objectContaining({ role: expected })] }));
    const saved = await persistence.loadSavedTeamWithTrust({ scope: 'workspace', slug: 'integrators' });
    expect(saved?.document.members[0].role).toBe(expected);
    await expect(persistence.replaceSavedTeam(saved!.document, ops)).resolves.toBe(true);
    expect(live).toEqual([expect.objectContaining({ id: members[0].id, role: expected })]);
    expect(role(disk.files.get(TEAM))).toBe(expected);
    // The file the switch wrote is itself a valid outgoing team.
    await expect(persistence.replaceSavedTeam(other, ops)).resolves.toBe(true);
    expect(roleNotices()).toEqual([]);
  });

  it('Builder refuses a Custom role that is only control characters or spaces, in the parse and the reason', () => {
    for (const customRole of ['\u0000\t', '   ']) {
      const raw = { name: 'Integrator', roleKey: 'custom', customRole, providerId: 'roam', model: 'test-model',
        systemPrompt: 'Integrate.', skillIds: [], playbooks: [], mcpServers: [] };
      expect(parseAgentBuilderSavePayload(raw, view)).toBeUndefined();
      expect(describeAgentBuilderSaveProblem(raw, view)).toContain('Custom role name');
    }
  });
});

describe('v0.9.104 B1: an unchanged Builder save keeps every playbook of its role, and reopening shows each one selected', () => {
  const shippedCatalog = parseSkillCatalog(JSON.parse(readFileSync('marketplace/skills.json', 'utf8')));
  const analystPlaybooks = ROLE_TEMPLATES['contract-analyst'].playbooks ?? [];
  function viewFor(playbooks: string[], skills = shippedCatalog, id = 'analyst'): AgentBuilderViewModel {
    return { mode: 'edit', agent: { id, name: 'Contract Analyst', role: 'custom', roleKey: 'contract-analyst', roleLabel: 'custom',
      providerId: 'roam', model: 'test-model', systemPrompt: 'Keep instructions', skillIds: ['documentation'], playbooks, mcpServers: [] },
      roles: [{ id: 'contract-analyst', name: 'Contract Analyst', role: 'custom', systemPrompt: 'Role instructions',
        skillIds: ['documentation'], playbookIds: analystPlaybooks, model: 'test-model', providerId: 'roam' }],
      providers: [{ id: 'roam', name: 'Test', models: [{ id: 'test-model', name: 'Test' }] }],
      capabilities: [{ id: 'documentation', name: 'Documentation', category: 'documentation', description: 'Write', requiredTools: ['read', 'write'] }],
      mcpServers: [], catalog: { agents: [], skills, mcp: [] }, skillLibraryUrl: '' } as AgentBuilderViewModel;
  }
  /** The person opens the agent in the real Builder page and presses Save without changing anything. */
  function unchangedSave(view: AgentBuilderViewModel): unknown {
    const boot = bootWebviewScript(renderAgentBuilderHtml({ cspSource: 'test:' } as never, view), { document: { querySelectorAll: () => [] } });
    for (const [id, value] of Object.entries({ role: 'contract-analyst', name: 'Contract Analyst', provider: 'roam', model: 'test-model',
      systemPrompt: 'Keep instructions', toolProtocol: 'auto' })) {
      if (!boot.elements.has(id)) boot.elements.set(id, { ...boot.elements.get('role')! });
      boot.elements.get(id)!.value = value;
    }
    for (const handler of boot.listeners.click ?? []) handler({ target: { closest: (selector: string) => selector === '#saveButton' ? {} : null } });
    return (boot.postedMessages.find((value: any) => value.command === 'save') as { payload: unknown }).payload;
  }
  const shownSelected = (view: AgentBuilderViewModel) => {
    const html = renderAgentBuilderHtml({ cspSource: 'test:' } as never, view);
    return [...html.matchAll(/data-playbook-id="([^"]+)" checked/g)].map((match) => match[1]);
  };

  it('Contract Analyst through the page, the parser and the host save: all 7 playbooks stay bound and show as selected when reopened', async () => {
    expect(analystPlaybooks).toHaveLength(7);
    const current = new AgentConfigBuilder().fromTemplate('contract-analyst').build();
    current.playbooks = [...analystPlaybooks];
    const h = fixture(current);
    const view = viewFor(current.playbooks, shippedCatalog, current.id);
    expect(shownSelected(view).sort()).toEqual([...analystPlaybooks].sort());
    const parsed = parseAgentBuilderSavePayload(unchangedSave(view), view);
    expect(parsed?.playbooks).toEqual(analystPlaybooks);
    Object.assign(h.payload, parsed);
    expect((await h.save()).ok).toBe(true);
    const saved = h.sessions[0].config.playbooks ?? [];
    expect(saved).toEqual(analystPlaybooks);
    // Reopened from what was stored: every playbook is selected again, and a second unchanged save keeps them.
    const reopened = viewFor(saved, shippedCatalog, current.id);
    expect(shownSelected(reopened).sort()).toEqual([...analystPlaybooks].sort());
    expect(parseAgentBuilderSavePayload(unchangedSave(reopened), reopened)?.playbooks).toEqual(analystPlaybooks);
  });

  it('a save keeps every playbook the host handed the form even when the catalog lacks it; an id the host never offered is refused', () => {
    const view = viewFor(['legacy-agent-playbook'], []);
    const raw = (playbooks: string[]) => ({ name: 'Contract Analyst', roleKey: 'contract-analyst', providerId: 'roam', model: 'test-model',
      systemPrompt: 'Keep instructions', skillIds: ['documentation'], playbooks, mcpServers: [] });
    // The agent's own and the role template's playbooks survive with an empty catalog.
    expect(parseAgentBuilderSavePayload(raw(['legacy-agent-playbook', ...analystPlaybooks]), view)?.playbooks)
      .toEqual(['legacy-agent-playbook', ...analystPlaybooks]);
    expect(parseAgentBuilderSavePayload(raw(['invented-by-the-page', 'legacy-agent-playbook']), view)?.playbooks).toEqual(['legacy-agent-playbook']);
    // A new agent has no stored playbooks of its own to keep.
    expect(parseAgentBuilderSavePayload(raw(['legacy-agent-playbook']), { ...view, mode: 'new' })?.playbooks).toEqual([]);
  });

  it('every playbook of every built-in role template is in the catalog, so the Builder can show and offer it', () => {
    const catalogued = new Set(shippedCatalog.map((skill) => skill.id));
    const missing = Object.entries(ROLE_TEMPLATES).flatMap(([key, template]) => (template.playbooks ?? [])
      .filter((id) => !catalogued.has(id)).map((id) => `${key}: ${id}`));
    expect(missing).toEqual([]);
  });
});
