import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { configureActivatedCli } from './support/activatedCliIsolation';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

import { PersistenceManager } from '../state/PersistenceManager';
import { AccessTable } from '../host/AccessTable';
import { RunLedger } from '../observability/RunLedger';
import { HostRegistry } from '../history/HostRegistry';
import { WINDOWS_POWERSHELL_ARGS } from '../host/windowsPowerShell';
import { CodexBackend } from '../backend/CodexBackend';
import { ClaudeHeadlessBackend } from '../backend/ClaudeHeadlessBackend';
import { OpenAICompatBackend } from '../backend/OpenAICompatBackend';
import { AgentConfigBuilder } from '../roles/RoleConfig';
import { agentRouteFromLegacyConfig } from '../routes/ConnectionRegistry';
import type { BackendEvent } from '../backend/AgentBackend';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { applySavedPermissions, narrowImportedTeamMember } from '../state/TeamRosterRestore';
import type { SessionManager } from '../session/SessionManager';
import type { AgentConfig } from '../types';
import { agent, context, flush, installActivatedExtension, pumpWhile, requests, scripts, workspace } from './support/activatedHarness';
import { recordPanels } from './support/setupGuidePage';

vi.setConfig({ testTimeout: 60_000 });
const testCases = [
  { id: 'reviewer-now-on', choice: 'allow', latencyMs: 0 },
  { id: 'reviewer-now-off', choice: 'deny', latencyMs: 0 },
  { id: 'reviewer-delayed-on', choice: 'allow', latencyMs: 60 },
  { id: 'reviewer-delayed-off', choice: 'deny', latencyMs: 60 },
] as const;
const refusalCases = [
  { id: 'reviewer-store-failure', failure: 'store', latencyMs: 0 },
  { id: 'reviewer-store-delayed', failure: 'store', latencyMs: 60 },
  { id: 'reviewer-stale-source', failure: 'source', latencyMs: 0 },
  { id: 'reviewer-stale-delayed', failure: 'source', latencyMs: 60 },
] as const;
const pm = { ...agent('pm', 'foreign-pm', 'Foreign PM', 'fixture-model'),
  allowedTools: ['read', 'write', 'delegate'], executePreference: 'deny' as const, publicSearch: 'off' as const,
  mediaModels: { transcription: 'off' as const } };
const missingSource = agent('contract-analyst', 'reviewer-missing', 'Missing source reviewer', 'fixture-model');
const scopeCases = ['idle', 'running', 'starting', 'stop', 'read-error', 'access-error'].map(state => ({ state, member: {
  ...agent('contract-analyst', `scoped-${state}`, `Scoped ${state}`, `model-${state}`),
  allowedTools: ['read', 'write'], folderAccess: [{ path: 'docs', permission: 'readwrite' as const }],
} }));
const nativeCases = [
  { route: 'codex' as const, provider: 'codex-cli', Backend: CodexBackend },
  { route: 'claude' as const, provider: 'claude-cli', Backend: ClaudeHeadlessBackend },
].map(item => {
  const member: AgentConfig = { ...new AgentConfigBuilder().fromTemplate('solo').setProviderById(item.provider)
    .setId(`imported-${item.route}`).setName(`Imported ${item.route}`).setModel('fixture-model').build(),
    backend: item.route, allowedTools: ['read', 'write', 'execute'] };
  return { ...item, member: { ...member, route: agentRouteFromLegacyConfig(member) } };
});
const workflowReviewer = { id: 'reviewer-after-workflow' };
const generalist = agent('generalist', 'generalist', 'Generalist', 'fixture-model');
const portable = [...[...testCases, ...refusalCases, workflowReviewer].map(({ id }) => ({ ...agent('contract-analyst', id, id, 'fixture-model'),
  allowedTools: ['read', 'execute'], executePreference: undefined })), pm, missingSource, generalist, ...[...scopeCases, ...nativeCases].map(({ member }) => member)];
const teamFile = path.join(workspace, '.unode', 'team.json');
const original = Buffer.from(JSON.stringify({ version: '1.0', members: portable, mcpServers: [], workflows: [] }));
const panels = recordPanels(host);
host.overrides['vscode.commands.executeCommand'] = async (command: string, ...args: unknown[]) => host.commands.get(command)?.(...args);
let notifyTeamChange: (() => void) | undefined;
const processOrigin = new AsyncLocalStorage<'checkpoint host identity' | 'fixture Git probe' | 'member'
  | 'narrowing watcher' | 'widening watcher'>();
const publishHostIdentity = HostRegistry.prototype.publishSelf;
const checkpointIdentity = vi.spyOn(HostRegistry.prototype, 'publishSelf').mockImplementation(function (this: HostRegistry) {
  return processOrigin.run(processOrigin.getStore() ?? 'checkpoint host identity', () => publishHostIdentity.call(this));
});
host.overrides['vscode.workspace.createFileSystemWatcher'] = (pattern: string) => ({
  onDidChange: (callback: () => void) => { if (pattern === '**/.unode/team.json') notifyTeamChange = callback; },
  onDidCreate() {}, onDidDelete() {}, dispose() {},
});
const trustListeners: Array<() => void> = [];
host.overrides['vscode.workspace.onDidGrantWorkspaceTrust'] = (listener: () => void) => {
  trustListeners.push(listener);
  return { dispose() {} };
};
const storage = () => new PersistenceManager(context as never, undefined, () => workspace, undefined, undefined,
  new RootScopedWorkspaceState(context.workspaceState as never, workspace));

beforeAll(async () => {
  await fs.mkdir(path.dirname(teamFile), { recursive: true });
  await fs.mkdir(path.join(workspace, 'docs', 'review'), { recursive: true });
  await fs.writeFile(teamFile, original);
  host.overrides['vscode.workspace.isTrusted'] = false;
});

installActivatedExtension(host, () => {}, { agents: 'stored' });
afterAll(async () => {
  checkpointIdentity.mockRestore();
  await (await import('../extension')).deactivate();
});

function showTeam() {
  const view = host.views.get('unode.teamPanel') as { resolveWebviewView: (surface: unknown) => void;
    sessionManager: SessionManager };
  expect(view).toBeDefined();
  let receive: ((message: { command: string; agentId: string }) => void) | undefined;
  let html = '';
  let renders = 0;
  const webview = { get html() { return html; }, set html(value: string) { html = value; renders++; },
    options: {}, cspSource: 'test:', asWebviewUri: (uri: unknown) => uri,
    onDidReceiveMessage: (handler: typeof receive) => { receive = handler; return { dispose() {} }; } };
  const staticViewEvent = () => ({ dispose() {} });
  view.resolveWebviewView({ webview, visible: true,
    onDidChangeVisibility: staticViewEvent, onDidDispose: staticViewEvent });
  return { webview, renders: () => renders,
    stopNow: (agentId: string) => receive?.({ command: 'stopAgent', agentId }),
    activeTools: (agentId: string) => view.sessionManager.get(agentId)?.config.allowedTools, manager: view.sessionManager };
}

async function openBuilder(id: string) {
  const panelCount = panels.length;
  void host.commands.get('unode.openAgentBuilder')?.(id);
  await pumpWhile(() => !panels.slice(panelCount).some(panel => panel.viewType === 'unodeAgentBuilder'
    && panel.webview.html.includes('let formToken =')), flush);
  const builder = panels.slice(panelCount).find(panel => panel.viewType === 'unodeAgentBuilder')!;
  expect(builder.webview.html).toContain('Save changes on this computer. The team file stays as it is.');
  const formToken = builder.webview.html.match(/let formToken = "([^"]+)"/)?.[1];
  expect(formToken).toBeTruthy();
  return { builder, formToken };
}

it('loads saved permissions before trust and keeps them when trust changes', async () => {
  const team = showTeam();
  const imported = () => storage().loadAgents().filter(member => member.importedTeamMember);
  expect(imported()).toHaveLength(portable.length);
  expect(imported().every(member => member.importedTeamMember?.savedPermissionsApplied === true)).toBe(true);
  expect(imported().find(member => member.id === pm.id)).toMatchObject({
    executePreference: 'deny', publicSearch: 'off', mediaModels: { transcription: 'off' },
  });
  expect(team.activeTools(pm.id)).toEqual(expect.arrayContaining(['read', 'write', 'delegate']));
  for (const { member } of nativeCases) expect(team.activeTools(member.id)).toEqual(['read', 'write', 'execute']);
  const approval = JSON.stringify(imported().map(member => [member.autoApprove, member.autonomyMode, member.env, member.mcpServers]));
  const page = team.webview.html;
  expect(page).not.toContain('off on this computer');
  host.overrides['vscode.workspace.isTrusted'] = true;
  expect(trustListeners.length).toBeGreaterThan(0);
  for (const listener of trustListeners) listener();
  expect(team.activeTools(pm.id)).toEqual(expect.arrayContaining(['read', 'write', 'delegate']));
  expect(team.activeTools(pm.id)).not.toContain('execute');
  for (const { member } of nativeCases) expect(team.activeTools(member.id)).toEqual(['read', 'write', 'execute']);
  for (const { id } of testCases) expect(team.activeTools(id)).toEqual(['read', 'execute']);
  await pumpWhile(() => imported().some(member => member.importedTeamMember?.savedPermissionsApplied !== true), flush);
  expect(JSON.stringify(imported().map(member => [member.autoApprove, member.autonomyMode, member.env, member.mcpServers]))).toBe(approval);
  expect(team.webview.html).not.toMatch(/Review permissions|off on this computer/);
  expect(host.warnings.join('\n')).not.toContain('ignored widening values');
  expect(await fs.readFile(teamFile)).toEqual(original);
});

it.each(testCases)('keeps the command choice of $id with $latencyMs ms storage latency', async ({ id, choice, latencyMs }) => {
  const team = showTeam();
  expect(await fs.readFile(teamFile)).toEqual(original);
  const { builder, formToken } = await openBuilder(id);
  const updatedName = `${id}-local`;
  const update = context.workspaceState.update;
  const writes: AgentConfig[] = [];
  context.workspaceState.update = async (key, value) => {
    const member = Array.isArray(value) ? value.find(row => row?.id === id && row?.name === updatedName) as AgentConfig | undefined : undefined;
    if (member && latencyMs) await new Promise<void>(resolve => setTimeout(resolve, latencyMs));
    await update(key, value);
    if (member) writes.push(member);
  };
  try {
    builder.receive?.({ command: 'save', formToken, payload: {
      id, name: updatedName, roleKey: 'contract-analyst', providerId: 'openai', model: 'fixture-model',
      systemPrompt: 'Local review instructions.', skillIds: [], playbooks: [], mcpServers: [], executePreference: choice,
    } });
    await pumpWhile(() => writes.length === 0 || !team.webview.html.includes(updatedName), flush, {
      detail: () => JSON.stringify({ notices: host.infos, warnings: host.warnings, form: builder.posted }),
    });
    const persisted = storage().loadAgents().find(member => member.id === id);
    expect(persisted).toMatchObject({ name: updatedName, executePreference: choice });
    expect(persisted?.allowedTools?.includes('execute')).toBe(choice === 'allow');
    expect(await fs.readFile(teamFile)).toEqual(original);
    const reloaded = await storage().loadTeamConfigForStartup();
    expect(reloaded.kind).toBe('ready');
    if (reloaded.kind !== 'ready' || !reloaded.document) throw new Error('The original team did not reload.');
    const sourceMember = reloaded.document.members.find(member => member.id === id)!;
    const scope = { limits: reloaded.toolLimits, workspaceRoot: workspace, trusted: true };
    expect(narrowImportedTeamMember(persisted!, sourceMember, scope)).toEqual(persisted);
    expect(applySavedPermissions([persisted!], scope)[0]).toBe(persisted);
  } finally {
    context.workspaceState.update = update;
  }
});

it('keeps the imported PM file-write and delegation rights through an ordinary save', async () => {
  const team = showTeam();
  const { builder, formToken } = await openBuilder(pm.id);
  const updatedName = 'Locally reviewed PM';
  builder.receive?.({ command: 'save', formToken, payload: {
    id: pm.id, name: updatedName, roleKey: 'pm', providerId: 'openai', model: 'fixture-model',
    systemPrompt: 'Local review instructions.', skillIds: ['project-management'], playbooks: [], mcpServers: [],
  } });
  await pumpWhile(() => !team.webview.html.includes(updatedName), flush);
  const saved = storage().loadAgents().find(member => member.id === pm.id);
  expect(saved?.allowedTools).toEqual(expect.arrayContaining(['write', 'delegate']));
  expect(saved?.allowedTools).not.toContain('execute');
  expect(await fs.readFile(teamFile)).toEqual(original);
});

it.each([0, 60])('preserves local grants across a team-rule save and %i ms watcher reread', async latencyMs => {
  const local = storage();
  await local.updateTeamConfig(current => ({ ...current!, completionVerification: latencyMs ? { mode: 'auto' } : { mode: 'disabled' } }));
  const updatedFile = await fs.readFile(teamFile);
  expect(JSON.parse(updatedFile.toString()).members).toEqual(JSON.parse(original.toString()).members);
  const team = showTeam();
  const previousRenders = team.renders();
  const liveFs = host.overrides['vscode.workspace.fs'] as { readFile(uri: { fsPath: string }): Promise<Uint8Array> };
  host.overrides['vscode.workspace.fs'] = { ...liveFs, async readFile(uri: { fsPath: string }) {
    if (uri.fsPath === teamFile && latencyMs) await new Promise<void>(resolve => setTimeout(resolve, latencyMs));
    return liveFs.readFile(uri);
  } };
  try {
    expect(notifyTeamChange).toBeDefined();
    notifyTeamChange?.();
    await pumpWhile(() => team.renders() === previousRenders, flush);
    expect(team.webview.html).toContain('Locally reviewed PM');
    expect(team.activeTools(pm.id)).toEqual(expect.arrayContaining(['write', 'delegate']));
    expect(team.activeTools('reviewer-now-on')).toContain('execute');
    const source = await local.loadTeamConfigForStartup();
    if (source.kind !== 'ready' || !source.imported || !source.document) throw new Error('A settings save changed the imported origin.');
    const restored = local.loadAgents().map(member => narrowImportedTeamMember(member, source.document!.members.find(row => row.id === member.id),
      { limits: source.toolLimits, workspaceRoot: workspace, trusted: true }));
    expect(restored.find(member => member.id === pm.id)?.allowedTools).toEqual(expect.arrayContaining(['write', 'delegate']));
    expect(restored.find(member => member.id === 'reviewer-now-on')?.allowedTools).toContain('execute');
    expect(await fs.readFile(teamFile)).toEqual(updatedFile);
  } finally {
    host.overrides['vscode.workspace.fs'] = liveFs;
  }
});

it('keeps the permission when a workflow save recreates the deleted team file', async () => {
  const local = storage();
  const team = showTeam();
  const id = workflowReviewer.id;
  const { builder, formToken } = await openBuilder(id);
  builder.receive?.({ command: 'save', formToken, payload: {
    id, name: id, roleKey: 'contract-analyst', providerId: 'openai', model: 'fixture-model',
    systemPrompt: 'Review notes.', skillIds: [], playbooks: [], mcpServers: [], executePreference: 'allow',
  } });
  await pumpWhile(() => !team.activeTools(id)?.includes('execute'), flush);
  const previousFile = await fs.readFile(teamFile);
  try {
    await fs.unlink(teamFile);
    await local.saveCustomWorkflows([]);
    const replacement = await local.loadTeamConfigForStartup();
    expect(replacement).toMatchObject({ kind: 'ready' });
    expect(replacement).not.toHaveProperty('imported');
    const previousRenders = team.renders();
    notifyTeamChange?.();
    await pumpWhile(() => team.renders() === previousRenders, flush);
    expect(team.activeTools(id)).toContain('execute');
    expect(team.manager.get('reviewer-store-failure')?.config.importedTeamMember?.commandsAvailable).toBe(true);
  } finally {
    await fs.writeFile(teamFile, previousFile);
  }
});

it.each(refusalCases)('keeps $id off after a $failure error with $latencyMs ms storage latency', async ({ id, failure, latencyMs }) => {
  const team = showTeam();
  Object.assign(team.manager.get(id)!.config, { allowedTools: ['read'], executePreference: 'deny' });
  await storage().saveAgents(team.manager.getAll().map(session => session.config));
  const { builder, formToken } = await openBuilder(id);
  const prior = await fs.readFile(teamFile);
  const updatedName = `${id}-not-applied`;
  const update = context.workspaceState.update;
  context.workspaceState.update = async (key, value) => {
    const candidate = Array.isArray(value) && value.some(member => member?.id === id && member?.name === updatedName);
    if (!candidate) return update(key, value);
    if (latencyMs) await new Promise<void>(resolve => setTimeout(resolve, latencyMs));
    if (failure === 'store') throw new Error('test local storage failure');
    const replacement = JSON.parse(prior.toString());
    replacement.members.find((member: AgentConfig) => member.id === id).executePreference = 'deny';
    await fs.writeFile(teamFile, JSON.stringify(replacement));
    await update(key, value);
  };
  try {
    builder.receive?.({ command: 'save', formToken, payload: {
      id, name: updatedName, roleKey: 'contract-analyst', providerId: 'openai', model: 'fixture-model',
      systemPrompt: 'Local review instructions.', skillIds: [], playbooks: [], mcpServers: [], executePreference: 'allow',
    } });
    const rejected = () => builder.posted.find(message => (message as { command?: string }).command === 'saveProblem');
    await pumpWhile(() => !rejected(), flush);
    expect(rejected()).toMatchObject({ text: failure === 'store' ? 'Changes were not saved. Try saving again.'
      : expect.stringContaining('The team changed') });
    expect(team.activeTools(id)).not.toContain('execute');
    expect(storage().loadAgents().find(member => member.id === id)?.allowedTools).not.toContain('execute');
  } finally {
    context.workspaceState.update = update;
    if (failure === 'source') await fs.writeFile(teamFile, prior);
    builder.dispose();
  }
});

it('saves local form edits after the imported source disappears', async () => {
  const team = showTeam();
  expect(team.activeTools(missingSource.id)).toContain('read');
  const { builder, formToken } = await openBuilder(missingSource.id);
  const prior = await fs.readFile(teamFile);
  const previousRenders = team.renders();
  await fs.unlink(teamFile);
  try {
    notifyTeamChange?.();
    await pumpWhile(() => team.renders() === previousRenders, flush);
    const name = 'Local name while source is missing';
    builder.receive?.({ command: 'save', formToken, payload: {
      id: missingSource.id, name, roleKey: 'contract-analyst', providerId: 'openai', model: 'fixture-model',
      systemPrompt: 'Local instructions.', skillIds: team.manager.get(missingSource.id)!.config.skills!.map(skill => skill.id), playbooks: [], mcpServers: [],
    } });
    const saveProblem = () => builder.posted.find(message => (message as { command?: string }).command === 'saveProblem');
    await pumpWhile(() => !team.webview.html.includes(name) && !saveProblem(), flush);
    expect(saveProblem()).toBeUndefined();
    const saved = storage().loadAgents().find(member => member.id === missingSource.id);
    expect(saved?.allowedTools).toContain('read');
    expect(saved?.importedTeamMember?.generation).toBeTruthy();
    await expect(fs.stat(teamFile)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await fs.writeFile(teamFile, prior);
  }
});


const limitsNotice = "New team-file limits apply from this agent's next turn.";

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

const resultFor = (handle: string) => ({ handle, resultRevision: 1, ref: 'reviewer-after-workflow', text: 'The imported PM has a result to review.' });
const modelRequests = (model: string, offset: number) => requests.slice(offset).filter(request => request.model === model);
const toolNames = (request: (typeof requests)[number]) => request.tools?.map(tool => tool.function.name);

async function writeNarrowedMember(member: AgentConfig, patch: Partial<AgentConfig>, notify = true) {
  const updated = JSON.parse(original.toString());
  Object.assign(updated.members.find((entry: AgentConfig) => entry.id === member.id), patch);
  await fs.writeFile(teamFile, JSON.stringify(updated));
  if (notify) notifyTeamChange?.();
}

it('reopens Agent Builder with Documentation selected after the imported file removes Write', async () => {
  const team = showTeam();
  const { id } = generalist;
  const prior = await fs.readFile(teamFile);
  const { builder, formToken } = await openBuilder(id);
  const payload = {
    id, name: 'Generalist', roleKey: 'generalist', providerId: 'openai', model: 'fixture-model',
    systemPrompt: 'Write docs.', skillIds: ['documentation'], playbooks: [], mcpServers: [],
  };
  try {
    builder.receive?.({ command: 'save', formToken, payload });
    await pumpWhile(() => !team.activeTools(id)?.includes('write'), flush);
    builder.dispose();
    await writeNarrowedMember(generalist, { allowedTools: ['read', 'search', 'message', 'execute'] });
    await pumpWhile(() => !!team.activeTools(id)?.includes('write'), flush);
    await host.commands.get('unode.openAgentBuilder')?.(id);
    const reopened = panels.findLast(panel => panel.viewType === 'unodeAgentBuilder')!;
    try {
      expect(reopened).not.toBe(builder);
      await pumpWhile(() => !reopened.webview.html.includes('let formToken ='), flush);
      const documentation = reopened.webview.html.match(
        /<label class="check">\s*<input[^>]*data-capability-id="documentation"[\s\S]*?<\/label>/,
      )?.[0];
      expect(documentation).toMatch(/data-capability-id="documentation"[^>]* checked>/);
      expect(documentation).toContain('Resulting permissions: read files, search, message</span>');
      expect(documentation).toContain('The team file keeps Write files off for this agent.');
      const reopenedToken = reopened.webview.html.match(/let formToken = "([^"]+)"/)?.[1];
      reopened.receive?.({ command: 'save', formToken: reopenedToken,
        payload: { ...payload, skillIds: ['documentation', 'code-generation'] } });
      const saveProblem = () => reopened.posted.find(message => (message as { command?: string }).command === 'saveProblem');
      await pumpWhile(() => !saveProblem(), flush);
      expect(saveProblem()).toMatchObject({ text: 'The team file keeps Write files off for this agent. No changes were saved.' });
      expect(team.activeTools(id)).not.toContain('write');
    } finally {
      reopened.dispose();
    }
  } finally {
    builder.dispose();
    await fs.writeFile(teamFile, prior);
  }
});

async function finishTeamFileRefresh(origin: 'narrowing watcher' | 'widening watcher') {
  let completed = false;
  const inputsChanged = AccessTable.prototype.inputsChanged;
  const change = vi.spyOn(AccessTable.prototype, 'inputsChanged').mockImplementation(function (this: AccessTable, agentId) {
    inputsChanged.call(this, agentId);
    // This notification follows publication on both paths. Let the watcher finish its synchronous tail.
    if (processOrigin.getStore() === origin) queueMicrotask(() => { completed = true; });
  });
  try {
    expect(notifyTeamChange).toBeDefined();
    processOrigin.run(origin, notifyTeamChange!);
    await pumpWhile(() => !completed, flush, { detail: () => origin });
  } finally {
    change.mockRestore();
  }
}

function heldGitProbe() {
  const gateForProbe = gate();
  const finished = gateForProbe.wait.then(() => processOrigin.run('fixture Git probe', () => {
    execFileSync('git', ['--version'], { cwd: workspace, windowsHide: true });
  }));
  return async () => {
    gateForProbe.release();
    await finished;
  };
}

function isHostIdentityProbe(method: string, program: string, argv: readonly string[]): boolean {
  return (process.platform === 'win32' && method === 'spawn' && program === 'powershell'
      && isDeepStrictEqual(argv, WINDOWS_POWERSHELL_ARGS))
    || (process.platform === 'darwin' && method === 'execFile'
      && ((program === 'sysctl' && isDeepStrictEqual(argv, ['-n', 'kern.boottime']))
        || (program === 'ps' && isDeepStrictEqual(argv, ['-o', 'pid=,lstart=', '-p', String(process.pid)]))));
}

it.each(scopeCases.slice(0, 2))('keeps the $state HTTP agent on its backend until its next turn', async ({ member, state }) => {
  const team = showTeam();
  const { manager } = team;
  const start = vi.spyOn(OpenAICompatBackend.prototype, 'start');
  const stop = vi.spyOn(OpenAICompatBackend.prototype, 'stop');
  const calls: { origin: string; method: string; program: string; background: boolean }[] = [];
  // The watcher-start mutant may reach this fixture executable only. The guard redirects it to a no-op Node child.
  const fakeCli = { executable: path.join(workspace, 'fixture-http-watcher-cli'), args: () => ['-e', ''] };
  configureActivatedCli(fakeCli, (method, command, argv) => {
    const origin = processOrigin.getStore() ?? 'unattributed';
    const program = path.basename(command.replace(/^"|"$/g, '')).replace(/\.exe$/i, '').toLowerCase();
    const background = (origin === 'fixture Git probe' && method === 'execFileSync' && program === 'git'
        && isDeepStrictEqual(argv, ['--version']))
      || (origin === 'checkpoint host identity' && isHostIdentityProbe(method, program, argv));
    calls.push({ origin, method, program, background });
  });
  const releaseNarrowingProbe = heldGitProbe();
  const releaseWideningProbe = heldGitProbe();
  let finish!: () => void;
  const hold = new Promise<void>(resolve => { finish = resolve; });
  scripts.set(member.model, () => ({ text: 'Narrowing fixture reply.', ...(state === 'running' ? { hold } : {}) }));
  const requestCount = () => requests.filter(request => request.model === member.model).length;
  try {
    // Set up a local write permission so the next request proves its removal from the HTTP tool surface.
    manager.get(member.id)!.config.allowedTools = ['read', 'write'];
    await processOrigin.run('member', () => manager.start(member.id, { pin: 'take' }));
    const backend = manager.getBackend(member.id);
    const beforeStarts = start.mock.calls.length;
    const send = (from: string, kind: 'ask.question' | 'task.assign', instruction: string) =>
      processOrigin.run('member', () => manager['bus'].send(from, member.id, kind, { instruction }));
    if (state === 'running') {
      send('user', 'ask.question', 'First request');
      await pumpWhile(() => requestCount() < 1, flush);
      const earlier = requests.find(request => request.model === member.model);
      expect(earlier?.tools?.map(tool => tool.function.name)).toContain('write_file');
      expect(manager.get(member.id)?.status).toBe('running');
      send(pm.id, 'task.assign', 'Queued assignment');
    }
    const narrowed = [{ path: path.join(workspace, 'docs', 'review'), permission: 'read' }];
    const expectUnchangedLaunch = () => {
      expect(calls.filter(call => !call.background), 'Unexpected process attempt').toEqual([]);
      expect(manager.deliverySnapshot(member.id).replacing, 'Replacement before turn admission').toBe(false);
      expect(manager.getBackend(member.id), 'Backend changed before turn admission').toBe(backend);
      expect(manager.get(member.id)?.status).toBe(state);
      expect(manager.get(member.id)?.config.folderAccess, 'Narrowed folder intersection').toEqual(narrowed);
      expect(manager.get(member.id)?.config.allowedTools).toEqual(['read']);
      expect(start).toHaveBeenCalledTimes(beforeStarts);
      expect(stop).not.toHaveBeenCalled();
      expect(requestCount()).toBe(state === 'running' ? 1 : 0);
    };
    await writeNarrowedMember(member, {
      allowedTools: ['read'], folderAccess: [{ path: path.join('docs', 'review'), permission: 'read' }],
    }, false);
    await finishTeamFileRefresh('narrowing watcher');
    await pumpWhile(() => storage().loadAgents().find(agent => agent.id === member.id)?.folderAccess?.[0]?.permission !== 'read', flush);

    await releaseNarrowingProbe();
    expect(calls.filter(call => call.origin === 'fixture Git probe' && call.background)).toHaveLength(1);
    expectUnchangedLaunch();
    expect(team.webview.html.includes(limitsNotice)).toBe(state === 'running');

    // A wider edit cannot undo the intersection, even before the narrowed launch exists.
    await fs.writeFile(teamFile, original);
    await finishTeamFileRefresh('widening watcher');
    await releaseWideningProbe();
    expect(calls.filter(call => call.origin === 'fixture Git probe' && call.background)).toHaveLength(2);
    expectUnchangedLaunch();

    if (state === 'idle') send('user', 'ask.question', 'Send after narrowing');
    finish();
    await pumpWhile(() => requestCount() < (state === 'running' ? 2 : 1), flush);
    expect(manager.getBackend(member.id)).not.toBe(backend);
    expect(start).toHaveBeenCalledTimes(beforeStarts + 1);
    expect(stop).toHaveBeenCalledTimes(1);
    const request = requests.filter(request => request.model === member.model).at(-1)!;
    const names = request.tools?.map(tool => tool.function.name);
    expect(names).toContain('read_file');
    expect(names, 'Next request advertises the narrowed tools').not.toContain('write_file');
    if (state === 'running') {
      expect(JSON.stringify(request.messages)).toContain('Queued assignment');
      expect(JSON.stringify(request.messages)).toContain('Narrowing fixture reply.');
    }
    await pumpWhile(() => manager.get(member.id)?.status !== 'idle', flush);
    expect(requestCount()).toBe(state === 'running' ? 2 : 1);
    expect(calls.filter(call => !call.background), 'Unexpected process attempt').toEqual([]);
    expect(team.webview.html).not.toContain(limitsNotice);
  } finally {
    finish();
    configureActivatedCli();
    start.mockRestore();
    stop.mockRestore();
    scripts.delete(member.model);
    await manager.stop(member.id);
    await fs.writeFile(teamFile, original);
  }
});

it('rechecks the team file after asynchronous start preparation', async () => {
  const { member } = scopeCases[2];
  const { manager } = showTeam();
  const deps = manager['deps'];
  const prepare = deps.prepareBackendStart;
  const factory = vi.spyOn(deps, 'createBackend');
  let prepared = false;
  let proceed!: () => void;
  const pause = new Promise<void>(resolve => { proceed = resolve; });
  deps.prepareBackendStart = async config => {
    if (config.id === member.id && !prepared) {
      prepared = true;
      await pause;
    }
    await prepare?.(config);
  };
  try {
    const starting = manager.start(member.id, { pin: 'take' });
    await pumpWhile(() => !prepared, flush);
    await writeNarrowedMember(member, { allowedTools: ['read'] }, false);
    proceed();
    await starting;
    expect(factory.mock.calls.filter(([config]) => config.id === member.id).map(([config]) => config.allowedTools))
      .toEqual([['read']]);
    expect(manager.get(member.id)?.status).toBe('idle');
  } finally {
    proceed();
    factory.mockRestore();
    deps.prepareBackendStart = prepare;
    await manager.stop(member.id);
    await fs.writeFile(teamFile, original);
  }
});

it.each(nativeCases)('rebuilds the $route launch with narrowed tools before delivery', async ({ route, Backend, member }) => {
  const { manager } = showTeam();
  const realStart = Backend.prototype.start;
  const launches: string[][] = [];
  // Keep the real factory and argument builders. Replace only the CLI transport with a ready event.
  const start = vi.spyOn(Backend.prototype, 'start').mockImplementation(async function (this: CodexBackend | ClaudeHeadlessBackend, env, options) {
    if (this instanceof CodexBackend) {
      if (this['config'].executePreference === 'deny') return realStart.call(this, env, options);
      launches.push(this.buildArgs());
    } else {
      this['toolGateSettingsPath'] = path.join(workspace, 'fixture-gate.json');
      launches.push(this['buildArgs']());
      this['toolGateSettingsPath'] = undefined;
    }
    (this as unknown as { emit(event: BackendEvent): void }).emit({ kind: 'ready' });
  });
  const send = vi.spyOn(Backend.prototype, 'sendUserTurn').mockImplementation(function (this: CodexBackend | ClaudeHeadlessBackend) {
    (this as unknown as { emit(event: BackendEvent): void }).emit({ kind: 'turn_complete', result: { text: 'Native route fixture reply.' } });
  });
  try {
    const config = manager.get(member.id)!.config;
    config.executePreference = 'allow';
    config.allowedTools = ['read', 'write', 'execute'];
    await manager.start(member.id, { pin: 'take' });
    const oldBackend = manager.getBackend(member.id);
    // Leave the watcher out of this test. Turn admission re-reads the file.
    await writeNarrowedMember(member, { allowedTools: ['read', 'execute'] }, false);
    manager['bus'].send(pm.id, member.id, 'task.assign', { instruction: 'Use the narrowed native launch' });
    await pumpWhile(() => send.mock.calls.length === 0, flush, { detail: () => manager.get(member.id)?.errorMessage ?? '' });
    expect(manager.getBackend(member.id)).not.toBe(oldBackend);
    expect(launches).toHaveLength(2);
    if (route === 'codex') {
      expect(launches[0]).toContain('sandbox_mode="workspace-write"');
      expect(launches[1]).toContain('sandbox_mode="read-only"');
      const refusal = vi.fn();
      manager.on('session.error', refusal);
      try {
        await writeNarrowedMember(member, { allowedTools: ['read'], executePreference: 'deny' }, false);
        manager['bus'].send('user', member.id, 'ask.question', { instruction: 'Commands Off must be enforced' });
        await pumpWhile(() => refusal.mock.calls.length === 0, flush);
        expect(manager.get(member.id)?.errorMessage).toContain('The team file keeps Run commands off');
        expect(send).toHaveBeenCalledTimes(1);
      } finally { manager.off('session.error', refusal); }
    } else {
      expect(launches[0]).not.toContain('Write');
      expect(launches[1]).toEqual(expect.arrayContaining(['--disallowedTools', 'Write', 'Edit']));
    }
  } finally {
    await manager.stop(member.id);
    start.mockRestore();
    send.mockRestore();
    await fs.writeFile(teamFile, original);
  }
});

it('delivers a prepared result once when an intervening turn is refused', async () => {
  const wakeResult = resultFor('prepared-result');
  const { manager } = showTeam();
  const deps = manager['deps'];
  const available = vi.spyOn(deps, 'workspaceAvailable');
  const prepared = vi.fn();
  const pause = gate();
  let ready = true;
  const consume = vi.fn(() => { ready = false; return true; });
  const offset = requests.length;
  scripts.set(pm.model, () => ({ text: 'Reviewed.' }));
  try {
    await manager.start(pm.id, { pin: 'take' });
    expect(manager.queueAsyncDelegationWake(pm.id, wakeResult, () => ready, consume, () => {
      prepared();
      return pause.wait;
    })).toBe(true);
    await pumpWhile(() => !prepared.mock.calls.length, flush);
    available.mockReturnValueOnce(false);
    manager['bus'].send('user', pm.id, 'ask.question', { instruction: 'Refused while wake preparation waits' });
    expect(available).toHaveLastReturnedWith(false);
    pause.release();
    await pumpWhile(() => !consume.mock.calls.length || manager.get(pm.id)?.status !== 'idle', flush);
    expect(modelRequests(pm.model, offset)).toHaveLength(1);
    expect(JSON.stringify(modelRequests(pm.model, offset)[0].messages)).toContain(wakeResult.text);
    expect(manager['bus'].query({ from: 'unode', to: pm.id })
      .filter(message => message.payload.metadata?.autoWake === 'async-delegation-result')).toHaveLength(1);
    expect(consume).toHaveBeenCalledTimes(1);
    expect(manager.pendingAsyncDelegationWakeCount(pm.id)).toBe(0);
  } finally {
    pause.release();
    available.mockRestore();
    await manager.stop(pm.id, undefined, 'host');
    scripts.delete(pm.model);
  }
});

it.each(['empty review save', 'lost result wake'])('reads again when the %s sends no turn', async outcome => {
  const wakeResult = resultFor(outcome);
  const { manager } = showTeam();
  const deps = manager['deps'];
  const pause = gate();
  const enter = vi.fn();
  const consume = vi.spyOn(deps, 'consumeReviewContinuationDurably').mockImplementation(async () => {
    enter();
    await pause.wait;
    return { consumed: [], saved: true };
  });
  const read = vi.spyOn(deps, 'refreshImportedTeamAuthority');
  let ready = true;
  const offset = requests.length;
  scripts.set(pm.model, () => ({ text: 'Ordinary reply.' }));
  try {
    await manager.start(pm.id, { pin: 'take' });
    if (outcome === 'empty review save') {
      manager['queueReviewContinuation'](pm.id, [{ handle: wakeResult.handle, revision: 1 }]);
      manager['retryAsyncDelegationWake'](pm.id);
    } else {
      manager.queueAsyncDelegationWake(pm.id, wakeResult, () => ready, () => true, () => {
        enter();
        return pause.wait;
      });
    }
    await pumpWhile(() => !enter.mock.calls.length, flush);
    ready = false;
    pause.release();
    await flush();
    expect(modelRequests(pm.model, offset)).toHaveLength(0);
    read.mockClear();
    manager['bus'].send('user', pm.id, 'ask.question', { instruction: 'Read the team file for this turn' });
    await pumpWhile(() => !modelRequests(pm.model, offset).length, flush);
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    pause.release();
    consume.mockRestore();
    read.mockRestore();
    await manager.stop(pm.id, undefined, 'host');
    scripts.delete(pm.model);
  }
});

it('keeps user messages and the owed result when the wake’s team-file read fails', async () => {
  const wakeResult = resultFor('failed-team-file-read');
  const { member } = scopeCases[4];
  const { manager } = showTeam();
  const pause = gate();
  const notice = vi.fn();
  manager.on('session.runtimeNotice', notice);
  const offset = requests.length;
  const read = vi.spyOn(PersistenceManager.prototype, 'loadTeamConfigForStartup');
  let ready = true;
  const consume = vi.fn(() => { ready = false; return true; });
  scripts.set(member.model, () => ({ text: 'Continued.' }));
  try {
    await manager.start(member.id, { pin: 'take' });
    const backend = manager.getBackend(member.id);
    const oldTools = [...manager.get(member.id)!.config.allowedTools];
    read.mockClear().mockImplementationOnce(async () => {
      await pause.wait;
      throw new Error('Fixture team-file read failure');
    });
    manager.queueAsyncDelegationWake(member.id, wakeResult, () => ready, consume);
    await pumpWhile(() => !read.mock.calls.length, flush);
    manager['bus'].send('user', member.id, 'ask.question', { instruction: 'Keep my queued request' });
    pause.release();
    await pumpWhile(() => !notice.mock.calls.length, flush);
    expect(notice).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(notice.mock.calls[0])).toContain('Fixture team-file read failure');
    expect(manager.getBackend(member.id)).toBe(backend);
    expect(manager.get(member.id)?.config.allowedTools).toEqual(oldTools);
    expect(modelRequests(member.model, offset)).toHaveLength(0);
    expect(manager.pendingAsyncDelegationWakeCount(member.id)).toBe(1);

    manager['bus'].send('user', member.id, 'ask.question', { instruction: 'A later turn can run' });
    await pumpWhile(() => !consume.mock.calls.length || manager.get(member.id)?.status !== 'idle', flush);
    const delivered = modelRequests(member.model, offset)
      .map(request => JSON.stringify(request.messages.findLast(message => message.role === 'user')));
    expect(delivered).toHaveLength(3);
    expect(delivered).toEqual(expect.arrayContaining([
      expect.stringContaining('Keep my queued request'), expect.stringContaining('A later turn can run'), expect.stringContaining(wakeResult.text),
    ]));
    expect(notice).toHaveBeenCalledTimes(1);
  } finally {
    pause.release();
    read.mockRestore();
    manager.off('session.runtimeNotice', notice);
    await manager.stop(member.id);
    scripts.delete(member.model);
  }
});

it('admits the narrowed turn when the access-table notification throws', async () => {
  const { member } = scopeCases[5];
  const { manager } = showTeam();
  const offset = requests.length;
  const notice = vi.fn();
  manager.on('session.runtimeNotice', notice);
  const changed = vi.spyOn(AccessTable.prototype, 'inputsChanged');
  scripts.set(member.model, () => ({ text: 'Narrowed reply.' }));
  try {
    await manager.start(member.id, { pin: 'take' });
    await writeNarrowedMember(member, { allowedTools: ['read'] }, false);
    changed.mockClear().mockImplementationOnce(() => { throw new Error('Fixture access-table failure'); });
    manager['bus'].send('user', member.id, 'ask.question', { instruction: 'Run under the published limit' });
    await pumpWhile(() => !modelRequests(member.model, offset).length && !notice.mock.calls.length, flush);
    expect(changed).toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
    expect(toolNames(modelRequests(member.model, offset)[0])).toContain('read_file');
    expect(toolNames(modelRequests(member.model, offset)[0])).not.toContain('write_file');
  } finally {
    changed.mockRestore();
    manager.off('session.runtimeNotice', notice);
    await manager.stop(member.id);
    scripts.delete(member.model);
    await fs.writeFile(teamFile, original);
  }
});

it('keeps Stop terminal when imported environment resolution fails after it', async () => {
  const { member } = scopeCases[2];
  const { manager } = showTeam();
  const pause = gate();
  const failure = new Error('Fixture environment resolution failure');
  const resolve = vi.spyOn(manager['deps'], 'resolveEnv').mockImplementationOnce(async () => {
    await pause.wait;
    throw failure;
  });
  const errors = vi.fn();
  manager.on('session.error', errors);
  try {
    const starting = manager.start(member.id, { pin: 'take' }).catch(error => error);
    await pumpWhile(() => !resolve.mock.calls.length, flush);
    await manager.stop(member.id);
    pause.release();
    expect(await starting).toMatchObject({ status: 'stopped' });
    expect(manager.get(member.id)?.status).toBe('stopped');
    expect(errors).not.toHaveBeenCalled();
  } finally {
    pause.release();
    resolve.mockRestore();
    manager.off('session.error', errors);
    await manager.stop(member.id);
  }
});

it('relaunches the idle imported PM before the result wake and the automatic review turn', async () => {
  const wakeResult = resultFor('review-after-relaunch');
  const { manager } = showTeam();
  const deps = manager['deps'];
  const ledger = new RunLedger();
  const taskStatus = vi.spyOn(deps, 'coordinatorTaskStatus')
    .mockImplementation((id, keep) => ledger.inspectTaskStatusWhere(id, keep));
  const reviewStatus = vi.spyOn(deps, 'coordinatorReviewStatus')
    .mockImplementation((id, handle) => ledger.inspectTaskStatus(id, [handle])[0]);
  const consumeReview = vi.spyOn(deps, 'consumeReviewContinuationDurably').mockImplementation(async (id, refs) => ({
    consumed: refs.filter(ref => ledger.recordReviewContinuation(id, ref, 'consumed')), saved: true,
  }));
  const offset = requests.length;
  const config = manager.get(pm.id)!.config;
  config.allowedTools = ['read', 'write', 'delegate'];
  scripts.set(pm.model, () => ({ text: 'PM fixture reply.' }));
  try {
    await manager.start(pm.id, { pin: 'take' });
    expect(manager.get(pm.id)?.status).toBe('idle');
    const initial = manager.getBackend(pm.id);
    await writeNarrowedMember(pm, { allowedTools: ['read', 'delegate'] });
    await pumpWhile(() => !!manager.get(pm.id)?.config.allowedTools.includes('write'), flush);
    expect(manager.getBackend(pm.id)).toBe(initial);
    expect(modelRequests(pm.model, offset)).toHaveLength(0);

    let ready = true;
    manager.queueAsyncDelegationWake(pm.id, wakeResult, () => ready, () => { ready = false; return true; });
    await pumpWhile(() => modelRequests(pm.model, offset).length < 1 || manager.get(pm.id)?.status !== 'idle', flush);
    const resultLaunch = manager.getBackend(pm.id);
    const [result] = modelRequests(pm.model, offset);
    expect(resultLaunch).not.toBe(initial);
    expect(JSON.stringify(result.messages)).toContain(wakeResult.text);
    expect(toolNames(result)).toContain('read_file');
    expect(toolNames(result)).not.toContain('write_file');

    const { handle, ref: agentId } = wakeResult;
    ledger.recordDelegationDispatched({ coordinatorId: pm.id, handle, requestedAgent: agentId, agentId,
      instruction: 'Review the completed work.', dispatchedAt: new Date().toISOString() });
    ledger.recordResultSettlement(ledger.resultIdentity(pm.id, handle)!, 'ready');
    ledger.recordDeliveryDelivered(handle, 'auto-wake', new Date().toISOString());
    expect(ledger.recordReviewContinuation(pm.id, { handle, revision: 1 }, 'scheduled')).toBe(true);
    await writeNarrowedMember(pm, { allowedTools: ['delegate'] });
    await pumpWhile(() => !!manager.get(pm.id)?.config.allowedTools.includes('read'), flush);
    expect(manager.getBackend(pm.id)).toBe(resultLaunch);
    expect(modelRequests(pm.model, offset)).toHaveLength(1);

    manager['resumeReviewContinuations'](pm.id);
    await pumpWhile(() => modelRequests(pm.model, offset).length < 2 || manager.get(pm.id)?.status !== 'idle', flush);
    const review = modelRequests(pm.model, offset)[1];
    expect(manager.getBackend(pm.id)).not.toBe(resultLaunch);
    expect(JSON.stringify(review.messages)).toContain('This is the one automatic review turn');
    expect(toolNames(review)).not.toContain('read_file');
    expect(toolNames(review)).not.toContain('write_file');
    expect(consumeReview).toHaveBeenCalledTimes(1);
  } finally {
    await manager.stop(pm.id);
    taskStatus.mockRestore();
    reviewStatus.mockRestore();
    consumeReview.mockRestore();
    scripts.delete(pm.model);
    await fs.writeFile(teamFile, original);
  }
});

it('ends the running turn from the Team row and uses narrowed tools on the next turn', async () => {
  const { member } = scopeCases[3];
  const team = showTeam();
  const { manager } = team;
  const pause = gate();
  const offset = requests.length;
  const stop = vi.spyOn(OpenAICompatBackend.prototype, 'stop');
  scripts.set(member.model, () => ({ text: 'Fixture reply.', hold: pause.wait }));
  try {
    manager.get(member.id)!.config.allowedTools = ['read', 'write'];
    await manager.start(member.id, { pin: 'take' });
    const before = manager.getBackend(member.id);
    manager['bus'].send('user', member.id, 'ask.question', { instruction: 'Stop this running turn' });
    await pumpWhile(() => !modelRequests(member.model, offset).length, flush);
    expect(toolNames(modelRequests(member.model, offset)[0])).toContain('write_file');
    await writeNarrowedMember(member, { allowedTools: ['read'] });
    await pumpWhile(() => !team.webview.html.includes(limitsNotice), flush);
    expect(team.webview.html).toMatch(new RegExp(`data-command="stopAgent" data-agent-id="${member.id}"\\s+title="[^"]+">Stop now</button>`));
    expect(manager.get(member.id)?.status).toBe('running');
    expect(stop).not.toHaveBeenCalled();

    team.stopNow(member.id);
    await pumpWhile(() => manager.get(member.id)?.status !== 'stopped', flush);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(manager.getBackend(member.id)).toBeUndefined();
    expect(manager.get(member.id)?.currentTask).toBeUndefined();
    pause.release();
    manager['bus'].send('user', member.id, 'ask.question', { instruction: 'Next turn after Stop' });
    await pumpWhile(() => modelRequests(member.model, offset).length < 2, flush);
    expect(manager.getBackend(member.id)).not.toBe(before);
    expect(toolNames(modelRequests(member.model, offset)[1])).toContain('read_file');
    expect(toolNames(modelRequests(member.model, offset)[1])).not.toContain('write_file');
  } finally {
    pause.release();
    stop.mockRestore();
    await manager.stop(member.id);
    scripts.delete(member.model);
    await fs.writeFile(teamFile, original);
  }
});
