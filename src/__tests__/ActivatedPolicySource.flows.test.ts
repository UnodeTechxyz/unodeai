import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { ConfigurationChangeEvent, WorkspaceConfiguration } from 'vscode';

/** Real activate() and the chat view's agent list; only VS Code and transport are stood in. */
const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.mock('../host/postWriteDiagnosticsSettle', () => ({ POST_WRITE_DIAGNOSTICS_SETTLE_MS: 0 }));
import { agent, installActivatedExtension, repositorySettingLayers, requests } from './support/activatedHarness';
import { AdminPolicyLoader } from '../settings/AdminPolicyLoader';
import { adminPolicyInstalled } from '../settings/AuthoritySettings';
import { TeamViewProvider } from '../views/TeamViewProvider';
import { effectivePolicyLines } from '../settings/EffectivePolicyView';
import { SessionManager } from '../session/SessionManager';
vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });

let chatProvider: any;
let screen: Parameters<Parameters<typeof installActivatedExtension>[1]>[0]['screen'];
const configurationListeners = new Set<(event: ConfigurationChangeEvent) => void>();
host.overrides['vscode.workspace.onDidChangeConfiguration'] = (listener: (event: ConfigurationChangeEvent) => void) => {
  configurationListeners.add(listener);
  return { dispose: () => configurationListeners.delete(listener) };
};
const policyStatus = { text: '', tooltip: '', visible: false, show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} };
host.overrides['vscode.window.createStatusBarItem'] = (_alignment: unknown, priority: number) => priority === 99 ? policyStatus
  : { show() {}, hide() {}, dispose() {} };
const narrowed = agent('senior-dev', 'narrowed', 'Narrowed', 'narrowed-model');
narrowed.commandNarrowing = { approvalMode: 'ask', allowedCommands: [] };
narrowed.autonomyMode = 'review';
narrowed.mediaModels = { transcription: 'off', imageGeneration: 'off' };
const bounded = agent('senior-dev', 'bounded', 'Bounded', 'bounded-model');
bounded.autonomyMode = 'full-access';
bounded.folderAccess = [{ path: process.cwd(), permission: 'readwrite' }];
let initialPublication: { ready: boolean; commands: number; views: number } | undefined;
beforeAll(() => {
  const refresh = AdminPolicyLoader.prototype.refresh;
  const firstRefresh = vi.spyOn(AdminPolicyLoader.prototype, 'refresh').mockImplementation(function (this: AdminPolicyLoader, reverify) {
    initialPublication = { ready: adminPolicyInstalled(), commands: host.commands.size, views: host.views.size };
    firstRefresh.mockRestore();
    return refresh.call(this, reverify);
  });
});
installActivatedExtension(host, (chat) => { chatProvider = chat.chatProvider; screen = chat.screen; },
  { agents: [agent('senior-dev', 'dev', 'Dev', 'dev-model'), narrowed, bounded] });

let initialBeforeInput: typeof initialPublication;
beforeAll(async () => {
  initialBeforeInput = initialPublication;
  const page = screen.page();
  for (const listener of page.listeners.click ?? []) listener({ isTrusted: true, target: page.body, preventDefault() {}, stopPropagation() {} });
  await screen.pump();
});

it('loads administrator policy after trusted input with the restored roster and editor surfaces ready', () => {
  expect(initialBeforeInput).toBeUndefined();
  expect(initialPublication).toEqual({ ready: true, commands: host.commands.size, views: host.views.size });
  expect(adminPolicyInstalled()).toBe(true);
  expect(host.commands.has('unode.openSettings')).toBe(true);
  expect(host.views.has('unode.chat')).toBe(true);
  expect(requests).toHaveLength(0);
});

const unode = () => (host.overrides['vscode.workspace.getConfiguration'] as (section: string) => WorkspaceConfiguration)('unode');
function announceSettingChange(key: string): void {
  const name = `unode.${key}`;
  for (const listener of configurationListeners) {
    listener({ affectsConfiguration: section => section === name || name.startsWith(`${section}.`) });
  }
}
async function setUserSetting(key: string, value: unknown): Promise<void> {
  await unode().update(key, value, true);
  announceSettingChange(key);
}
function setRepositorySetting(layer: 'workspace' | 'workspaceFolder', key: string, value: unknown): void {
  repositorySettingLayers[layer].set(`unode.${key}`, value);
  announceSettingChange(key);
}
/** What the chat view shows for an agent: its effective-policy facts and the lines in its selected Autonomy item. */
function shown(agentId: string) {
  const agents = chatProvider.syncAgents() as Array<{ id: string; effectivePolicy: any; autonomyMenu: any }>;
  const item = agents.find(a => a.id === agentId)!;
  const selected = item.autonomyMenu.items.find((entry: { mode: string }) => entry.mode === item.autonomyMenu.selected);
  return { policy: item.effectivePolicy, text: selected.description as string, limits: item.autonomyMenu.limits,
    details: effectivePolicyLines(item.effectivePolicy, true).join('\n') };
}

afterEach(async () => {
  repositorySettingLayers.workspace.clear(); repositorySettingLayers.workspaceFolder.clear();
  for (const key of ['commandApproval', 'allowedCommands', 'writeApproval', 'webAccess', 'imageGenerationConnection', 'transcriptionDefault']) await setUserSetting(key, undefined);
});

it('labels a workspace-only or workspace-folder-only permission value as not the person\'s choice', () => {
  setRepositorySetting('workspace', 'commandApproval', 'none');
  setRepositorySetting('workspaceFolder', 'writeApproval', 'ask');
  setRepositorySetting('workspace', 'webAccess', 'off');
  const { policy, text, details } = shown('dev');
  expect(policy.runCommands.value).toContain('Automatic');
  expect(policy.write.value).toContain('run automatically');
  expect(policy.runCommands.explicit).toBe(false);
  expect(policy.write.explicit).toBe(false);
  expect(policy.network.explicit).toBe('unknown');
  expect(text).toContain('Routine edits and commands can run without asking.');
  expect(text).not.toContain('Source:');
  expect(details).toMatch(/UnodeAi commands: Automatic\..*Choice: inherited\/default\./);
  expect(details).toMatch(/Public web access: Allow\..*Choice: provenance unknown\. Settings > Team > Permissions > Network access\./);
});

it('labels a User Settings value as explicit, also when it equals the default', async () => {
  const defaults = { commandApproval: unode().inspect('commandApproval')?.defaultValue, webAccess: unode().inspect('webAccess')?.defaultValue };
  expect(defaults).toEqual({ commandApproval: 'all', webAccess: 'allow' });
  await setUserSetting('commandApproval', 'all');
  await setUserSetting('webAccess', 'allow');
  const { policy, text, details } = shown('dev');
  expect(policy.runCommands.explicit).toBe(true);
  expect(policy.network.explicit).toBe(true);
  expect(text).not.toContain('Public web access:');
  expect(details).toMatch(/UnodeAi commands: Automatic\..*Choice: explicit\./);
  expect(details).toMatch(/Public web access: Allow\..*Choice: explicit\. Settings > Team > Permissions > Network access\./);
  // A default-only value is not a choice.
  expect(shown('dev').policy.write.explicit).toBe(false);
});

it('keeps an agent\'s own command narrowing and Autonomy choice as explicit sources', () => {
  setRepositorySetting('workspace', 'commandApproval', 'all');
  const { policy } = shown('narrowed');
  expect(policy.runCommands.value).toContain('Ask each');
  expect(policy.runCommands.explicit).toBe(true);
  expect(policy.write.explicit).toBe(true);
});

it('shows only a User Settings image connection; empty, absent or repository-only is None', async () => {
  expect(shown('dev').policy.imageConnection.value).toBe('No image connection selected.');
  setRepositorySetting('workspace', 'imageGenerationConnection', 'repo-images');
  setRepositorySetting('workspaceFolder', 'imageGenerationConnection', 'folder-images');
  expect(shown('dev').policy.imageConnection.value).toBe('No image connection selected.');
  await setUserSetting('imageGenerationConnection', '');
  expect(shown('dev').policy.imageConnection.value).toBe('No image connection selected.');
  await setUserSetting('imageGenerationConnection', 'user-images');
  expect(shown('dev').policy.imageConnection.value).toBe('user-images / gpt-image-2.6-flare from Defaults can’t generate images here.');
  expect(shown('dev').details).toContain('user-images / gpt-image-2.6-flare from Defaults can’t generate images here.');
});

it('shows the Ask fallback when the saved public web setting is invalid', async () => {
  await setUserSetting('webAccess', 'fixture-invalid-value');
  expect(shown('dev').details).toContain('Public web access: Ask.');
});

it('Team media overrides follow the actual User Settings defaults, not repository values', async () => {
  const provider = host.views.get(TeamViewProvider.viewType) as TeamViewProvider;
  const html = () => (provider as unknown as { _getHtml: (w: unknown) => string })._getHtml({ cspSource: 'test:' });
  const audio = { connectionId: 'unode', modelId: 'gpt-transcribe' };
  setRepositorySetting('workspace', 'transcriptionDefault', audio);
  setRepositorySetting('workspaceFolder', 'imageGenerationConnection', 'repo-images');
  expect(html()).not.toMatch(/(?:Transcription|Image): Off/);
  await setUserSetting('transcriptionDefault', audio);
  await setUserSetting('imageGenerationConnection', 'user-images');
  expect(html().match(/<span>(?:Transcription|Image): Off<\/span>/g)).toEqual(['<span>Transcription: Off</span>', '<span>Image: Off</span>']);
  provider.setCompact(true);
  expect(html()).toMatch(/title="Narrowed[^"]*Transcription: Off - Image: Off"/);
  expect(html()).not.toMatch(/title="Dev[^"]*(?:Transcription|Image): /);
  provider.setCompact(false);
});

it('retains explicit user restrictions and the member media Off choice at the activated display entry', async () => {
  await setUserSetting('webAccess', 'off');
  await setUserSetting('writeApproval', 'ask');
  await setUserSetting('imageGenerationConnection', 'user-images');
  setRepositorySetting('workspace', 'webAccess', 'allow');
  setRepositorySetting('workspaceFolder', 'writeApproval', 'none');
  const { policy } = shown('dev');
  expect(policy.network.value).toContain('Public web access: Off.');
  expect(policy.write).toMatchObject({ value: 'UnodeAi asks before file edits it manages.', explicit: true });
  expect(shown('narrowed').policy.imageConnection).toMatchObject({ value: 'Image generation is off for this agent.', explicit: true });
});

it('uses the live managed snapshot after activation without overwriting the user choices', async () => {
  const { fixturePolicy } = await import('./support/adminPolicyFixtureSetup');
  const { refreshAdminPolicy } = await import('../settings/AuthoritySettings');
  await setUserSetting('commandApproval', 'all');
  await setUserSetting('writeApproval', 'none');
  fixturePolicy.read = { kind: 'bytes', bytes: Buffer.from(JSON.stringify({ schemaVersion: 1, revision: 'fixture', commands: { mode: 'none' }, writes: 'ask', autonomy: 'review' })) };
  try {
    await refreshAdminPolicy();
    expect(shown('dev').policy.runCommands.value).toContain('Off');
    expect(shown('dev').policy.write.value).toContain('asks before file edits');
    expect(unode().inspect('commandApproval')?.globalValue).toBe('all');
    expect(unode().inspect('writeApproval')?.globalValue).toBe('none');
  } finally {
    fixturePolicy.read = { kind: 'absent', verified: true };
    await refreshAdminPolicy();
  }
  expect(shown('dev').policy.runCommands.value).toContain('Automatic');
  expect(shown('dev').policy.write.value).toContain('run automatically');
});

it('keeps the selected Autonomy description fixed and names each applicable limit once', async () => {
  const { fixturePolicy } = await import('./support/adminPolicyFixtureSetup');
  const { refreshAdminPolicy } = await import('../settings/AuthoritySettings');
  const taskScope = vi.spyOn(SessionManager.prototype, 'currentTurnHasTaskScope').mockImplementation(id => id === 'bounded');
  await setUserSetting('writeApproval', 'ask');
  fixturePolicy.read = { kind: 'bytes', bytes: Buffer.from(JSON.stringify({
    schemaVersion: 1, revision: 'fixture', commands: { mode: 'none' }, writes: 'none', publicWebAccess: 'off', autonomy: 'workspace',
  })) };
  try {
    await refreshAdminPolicy();
    const { text, limits, details } = shown('bounded');
    expect(text).toBe('Routine edits and commands can run without asking. Commands can reach outside the project.');
    expect(limits.map((limit: { name: string }) => limit.name)).toEqual([
      'your organization', 'commands off', 'file edit approval', 'Folder Access', 'this task',
    ]);
    expect(details).toContain('UnodeAi commands: Off.');
    expect(details).toContain('UnodeAi asks before file edits it manages.');
    expect(details).toContain('Your organization turned off public web');
  } finally {
    taskScope.mockRestore();
    fixturePolicy.read = { kind: 'absent', verified: true };
    await refreshAdminPolicy();
  }
});
it('updates the persistent organization status through warning-only, verified and removed states, without writing saved choices', async () => {
  const { fixturePolicy } = await import('./support/adminPolicyFixtureSetup');
  const { refreshAdminPolicy } = await import('../settings/AuthoritySettings');
  await setUserSetting('commandApproval', 'all');
  await setUserSetting('writeApproval', 'none');
  await setUserSetting('webAccess', 'allow');
  expect(policyStatus.visible).toBe(false);
  try {
    fixturePolicy.read = { kind: 'unverifiable', reason: 'synthetic verification failure' };
    await refreshAdminPolicy();
    expect(policyStatus.visible).toBe(true);
    expect(policyStatus.text).toContain('Organization settings couldn’t be verified');
    expect(policyStatus.tooltip).toContain('They weren’t applied.');
    await setUserSetting('allowedCommands', null); // old settings can explicitly leave the optional list empty
    expect(policyStatus.visible).toBe(true);
    expect(shown('dev').text).not.toContain('Managed by your organization');
    expect(shown('dev').policy.network.value).toContain('Public web access: Allow.');
    // Both tightening and relaxing a saved preference remain available; changing a preference starts no task.
    expect(unode().inspect('commandApproval')?.globalValue).toBe('all');
    expect(unode().inspect('writeApproval')?.globalValue).toBe('none');
    await chatProvider.deps.setApproval('command', 'none');
    await chatProvider.deps.setApproval('write', 'ask');
    expect(unode().inspect('commandApproval')?.globalValue).toBe('none');
    expect(unode().inspect('writeApproval')?.globalValue).toBe('ask');
    await chatProvider.deps.setApproval('command', 'all');
    await chatProvider.deps.setApproval('write', 'none');
    expect(unode().inspect('commandApproval')?.globalValue).toBe('all');
    expect(unode().inspect('writeApproval')?.globalValue).toBe('none');
    fixturePolicy.read = { kind: 'bytes', bytes: Buffer.from(JSON.stringify({
      schemaVersion: 1, revision: 'verified-fixture', commands: { mode: 'all' }, publicWebAccess: 'off',
    })) };
    await refreshAdminPolicy();
    expect(policyStatus.visible).toBe(true);
    expect(policyStatus.text).toBe('Managed by your organization');
    expect(policyStatus.tooltip).not.toContain('could not be verified');
    expect(policyStatus.tooltip).toContain('Providers and other connections can still receive data.');
    expect(shown('dev').limits).toEqual([]);
    fixturePolicy.read = { kind: 'unverifiable', reason: 'synthetic replacement failure' };
    await refreshAdminPolicy();
    expect(policyStatus.visible).toBe(true);
    expect(policyStatus.tooltip).toContain('Your previous organization settings still apply.');
    expect(shown('dev').policy.network.value).toContain('Your organization turned off public web searches and page fetches.');
  } finally {
    fixturePolicy.read = { kind: 'absent', verified: true };
    await refreshAdminPolicy();
  }
  expect(policyStatus.visible).toBe(false);
  expect(shown('dev').text).not.toContain('Managed by your organization');
  expect(unode().inspect('webAccess')?.globalValue).toBe('allow');
  expect(unode().inspect('commandApproval')?.globalValue).toBe('all');
  expect(unode().inspect('writeApproval')?.globalValue).toBe('none');
});
