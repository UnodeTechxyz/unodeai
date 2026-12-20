import { configureActivatedCli, setActivatedDiscoveredPrograms } from './support/activatedCliIsolation';
import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
// Several cases save settings and wait for multiple provider and roster refreshes.
vi.setConfig({ testTimeout: 60_000 });

import { CODEX_CLI_DEFAULT_MODEL } from '../backend/CodexBackend';
import { CUSTOM_GATEWAY_REGISTRY_FILE_NAME, type CustomGatewayRegistryV1 } from '../connections/CustomGatewayProfile';
import { FIRST_USE_REVEAL_HANDLED_KEY } from '../firstUse/installCohort';
import { modelForRole, ROLE_TEMPLATES } from '../roles/RoleConfig';
import { secretStorageKey } from '../secrets/secretStorageKey';
import type { AgentConfig } from '../types';
import { ChatViewProvider } from '../views/ChatViewProvider';
import { SettingsPanel } from '../views/SettingsPanel';
import { base, context, installActivatedExtension, requests } from './support/activatedHarness';
import { guidePage, recordPanels } from './support/setupGuidePage';
import { SetupGuidePanel } from '../views/SetupGuidePanel';

// Vitest's 1 s default is too short for a queued turn on a loaded Windows runner (CI run 50561349816).
const settled = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 10_000 });

const home = path.join(base, 'home', '.local', 'bin');
mkdirSync(home, { recursive: true });
const fixtureProgram = (name: string, folder = home) => {
  const file = path.join(folder, process.platform === 'win32' ? `${name}.exe` : name);
  writeFileSync(file, 'presence fixture only', { mode: 0o700 });
  return file;
};
const claude = fixtureProgram('claude', base);
const codex = fixtureProgram('codex');
// Only the program's readiness response is stood in. Discovery, the install card and
// Check again, first-team creation, and Add Agent all use the activated extension.
vi.mock('../firstUse/readinessService', async original => {
  const actual = await original<typeof import('../firstUse/readinessService')>();
  return { ...actual, createReadinessService: (host: Parameters<typeof actual.createReadinessService>[0]) =>
    actual.createReadinessService({ ...host, probes: () => ({
      ...host.probes(),
      claudeCheck: async () => ({ loggedIn: true }),
      cliAvailable: cli => cli === 'claude-cli',
    }) }),
  };
});

const customId = `custom:${'a'.repeat(32)}`;
const registry: CustomGatewayRegistryV1 = {
  schemaVersion: 1, registryRevision: 1, tombstones: [], retiredSecretRefs: [],
  profiles: [{
    schemaVersion: 1, connectionId: customId, displayName: 'Fixture Gateway', endpointBase: 'https://127.0.0.1/v1',
    billingKind: 'custom-account', state: 'active', revision: 1, secretRef: `custom-gateway:${'a'.repeat(32)}:${'1'.repeat(32)}`,
  }],
};
mkdirSync(context.globalStorageUri.fsPath, { recursive: true });
writeFileSync(path.join(context.globalStorageUri.fsPath, CUSTOM_GATEWAY_REGISTRY_FILE_NAME), JSON.stringify(registry));

const starts: string[] = [];
configureActivatedCli(undefined, (method, command) => {
  if (/^(claude|codex)(\.(exe|cmd|bat))?$/i.test(path.basename(command))) starts.push(`${method} ${command}`);
});

const keys = new Set<string>();
let changeSecret: (event: { key: string }) => void;
Object.assign(context.secrets, {
  get: async (key: string) => keys.has(key) ? 'fixture-key' : undefined,
  onDidChange: (listener: typeof changeSecret) => {
    changeSecret = listener;
    return { dispose() {} };
  },
});
const configListeners: Array<(event: { affectsConfiguration: (key: string) => boolean }) => void> = [];
host.overrides['vscode.workspace.onDidChangeConfiguration'] = (listener: typeof configListeners[number]) => {
  configListeners.push(listener);
  return { dispose() {} };
};
const panels = recordPanels(host);
let chat: any;
let screen: any;
await context.globalState.update(FIRST_USE_REVEAL_HANDLED_KEY, true);
installActivatedExtension(host, ready => { chat = ready.chatProvider; screen = ready.screen; starts.length = 0; }, { agents: [] });

const command = (name: string) => host.commands.get(`unode.${name}`)!;
const config = () => (host.overrides['vscode.workspace.getConfiguration'] as (name: string) => any)('unode');
async function set(name: string, value?: unknown) {
  await config().update(name, value);
  for (const listener of configListeners) listener({ affectsConfiguration: key => key === 'unode' || key === `unode.${name}` });
}
function storeKey(name: string) {
  const ref = secretStorageKey(name);
  keys.add(ref);
  changeSecret({ key: ref });
}
const picks = vi.fn(async (items: any[]) => items.find(item => item.roleKey === 'senior-dev') ?? items[0]);
host.overrides['vscode.window.showQuickPick'] = picks;
host.overrides['vscode.window.showInputBox'] = async () => 'New agent';
const descendants = (node: any): any[] => (node?.children ?? []).flatMap((child: any) => [child, ...descendants(child)]);

afterEach(async () => {
  for (const member of chat.currentState().agents) await command('agentRemove')(member.id);
  setActivatedDiscoveredPrograms([]);
  for (const ref of keys) { keys.delete(ref); changeSecret({ key: ref }); }
  for (const name of ['claudeCliPath', 'codexCliPath', 'defaultProvider', 'modelTiers', 'workbench.autoOpen']) await set(name);
  SettingsPanel.current?.dispose();
  panels.findLast(panel => panel.viewType === SetupGuidePanel.viewType)?.dispose();
  picks.mockClear();
});

it('shows the correct key source in first use and the Setup Guide', async () => {
  vi.stubEnv('UNODE_API_KEY', 'fixture-environment-key');
  try {
    changeSecret({ key: secretStorageKey('UNODE_API_KEY') });
    await set('workbench.autoOpen', false);
    await settled(async () => {
      await screen.pump();
      const connect = descendants(screen.page().elements.get('transcript'))
        .find(node => node.dataset?.firstUseAction === 'change-connection');
      expect(connect).toBeDefined();
      screen.page().dispatchElementEvent(connect, 'click');
    });
    await command('setupGuide')();
    const panel = panels.findLast(panel => panel.viewType === SetupGuidePanel.viewType)!;
    const guide = guidePage(panel);
    await guide.click('step', 'connections');
    const display = async (source: string, status: string) => {
      await settled(async () => {
        await screen.pump();
        await guide.pump();
        expect(screen.transcript()).toContain(source);
        expect(guide.text()).toContain(status);
      });
    };
    await display('Key from your environment', 'API key from your environment');
    expect.soft(guide.control('test-connection', 'unode')).toBeUndefined();
    expect.soft(guide.control('set-key', 'unode')?.textContent).toBe('Set API key');
    expect.soft(guide.text()).toContain('For an API key it only looks for a key, saved or in your environment.');
    await panel.receive?.({ command: 'action', action: 'test-connection', id: 'unode' });
    await settled(async () => {
      await guide.pump();
      expect(guide.outcome()).not.toBe('');
    });
    expect.soft(guide.outcome()).toBe('That action does not apply to what is shown now. The page shows the current state.');

    await guide.click('check');
    expect(guide.text()).toContain('Using the key from your environment.');
    expect(guide.text()).not.toContain('API key saved');
    storeKey('UNODE_API_KEY');
    await display('Saved key', 'API key set');
    expect(guide.control('test-connection', 'unode')?.textContent).toBe('Test');
    expect(guide.control('set-key', 'unode')?.textContent).toBe('Replace API key');
    expect.soft(guide.text()).not.toContain('Using the key from your environment.');
    expect(screen.transcript()).not.toContain('Key from your environment');
    expect(guide.text()).not.toContain('API key from your environment');

    await guide.click('check');
    expect(guide.text()).toContain('Unode: API key saved.');
    const ref = secretStorageKey('UNODE_API_KEY');
    keys.delete(ref);
    changeSecret({ key: ref });
    await display('Key from your environment', 'API key from your environment');
    expect.soft(guide.text()).not.toContain('Unode: API key saved.');
    expect(requests).toEqual([]);
  } finally {
    vi.stubEnv('UNODE_API_KEY', undefined);
    changeSecret({ key: secretStorageKey('UNODE_API_KEY') });
  }
});

it('keeps the new team composer enabled with an environment key, including after Remove key', async () => {
  const name = 'UNODE_API_KEY';
  const ref = secretStorageKey(name);
  const environmentKey = 'fixture-chat-environment-key';
  const deleteSecret = context.secrets.delete;
  const warn = host.overrides['vscode.window.showWarningMessage'];
  const fetch = vi.spyOn(globalThis, 'fetch');
  const setEnvironment = (value: string | undefined) => {
    vi.stubEnv(name, value);
    changeSecret({ key: ref });
  };
  const assertComposer = async (missing: boolean) => {
    await settled(async () => {
      chat.refresh();
      await screen.pump();
      expect(chat.currentState().repair).toBe(missing ? 'missing-credential' : undefined);
      expect(screen.page().elements.get('input').disabled).toBe(false);
      expect(screen.page().elements.get('send').disabled).toBe(missing);
    });
  };
  try {
    setEnvironment(environmentKey);
    await set('workbench.autoOpen', false);
    const members = await command('createDefaultTeam')({ e2e: true }) as AgentConfig[];
    expect(members[0]?.provider.providerId).toBe('unode');
    await screen.select(members[0].id);
    await assertComposer(false);

    setEnvironment(undefined);
    await assertComposer(true);

    setEnvironment(environmentKey);
    storeKey(name);
    await assertComposer(false);
    context.secrets.delete = async key => { keys.delete(key); changeSecret({ key }); };
    host.overrides['vscode.window.showWarningMessage'] = async () => 'Remove key';
    await command('openSettings')('providers', 'unode');
    const panel = panels.findLast(p => p.viewType === 'unodeSettings')!;
    await settled(() => expect(panel.webview.html).toContain('data-command="removeProviderKey"'));
    await panel.receive?.({ command: 'providerAction', cardId: 'provider:unode', action: 'removeProviderKey',
      revision: 1, clickId: 'remove-environment-fallback' });
    expect(panel.posted).toContainEqual(expect.objectContaining({ clickId: 'remove-environment-fallback', kind: 'ok' }));
    expect(keys.has(ref)).toBe(false);
    expect(await chat.deps.getRepairState(members[0].id)).toBeUndefined();
    await assertComposer(false);
    SettingsPanel.current?.dispose();
    await command('openSettings')('account');
    const account = panels.findLast(p => p.viewType === 'unodeSettings')!;
    await settled(() => expect(account.webview.html).toContain('data-account-state="environment-key"'));
    expect(account.webview.html).toContain('Unode API key found in your environment');
    expect(JSON.stringify([chat.currentState(), panel.posted, account.webview.html])).not.toContain(environmentKey);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    context.secrets.delete = deleteSecret;
    host.overrides['vscode.window.showWarningMessage'] = warn;
    fetch.mockRestore();
    setEnvironment(undefined);
  }
});

it('keeps the CLI installed after activation when adding a member to the first team', async () => {
  await set('workbench.autoOpen', false);
  const button = (action: string, id?: string) => descendants(screen.page().elements.get('transcript'))
    .find(node => node.dataset?.firstUseAction === action && (!id || node.dataset.connectionId === id));
  const click = async (action: string, id?: string) => {
    await settled(async () => {
      await screen.pump();
      expect(button(action, id)).toBeDefined();
    });
    screen.page().dispatchElementEvent(button(action, id), 'click');
    await screen.pump();
  };
  const admit = vi.spyOn(ChatViewProvider.prototype, 'admitFirstUseTask').mockReturnValue(true);
  try {
    if (chat.currentState().firstUse?.phase === 'task') await click('change-connection');
    await click('connect', 'claude-cli');
    expect(screen.transcript()).toContain('Install Claude Code');
    const installed = fixtureProgram('claude');
    setActivatedDiscoveredPrograms([installed]);
    await click('check-program');
    await settled(async () => {
      await screen.pump();
      expect(chat.currentState().firstUse?.phase).toBe('task');
    });
    screen.page().elements.get('input').value = 'Explain this fixture';
    await screen.sendBox();
    await click('start-team');
    await settled(() => expect(admit).toHaveBeenCalledOnce());
    expect(chat.deps.listAgents()).toContainEqual(expect.objectContaining({ role: 'pm', model: expect.stringMatching(/^claude-/) }));
    for (const addWithUnodeKey of [false, true]) {
      if (addWithUnodeKey) storeKey('UNODE_API_KEY');
      const added = await command('addAgent')() as AgentConfig;
      expect(added).toMatchObject({ provider: { providerId: 'anthropic' }, model: expect.stringMatching(/^claude-/) });
    }
    expect(picks.mock.calls.flatMap(([items]) => items)).not.toContain('Sign up for Unode');
    expect(starts).toEqual([]);
    expect(requests).toEqual([]);
  } finally {
    admit.mockRestore();
  }
});

it.each([false, true])('creates an E2E fixture on Unode with CLI available = %s', async available => {
  if (available) await set('claudeCliPath', claude);
  const panelCount = panels.length;
  const members = await command('createDefaultTeam')({ e2e: true }) as AgentConfig[];
  expect(members.length).toBeGreaterThan(1);
  for (const member of members) {
    expect(member.provider.providerId).toBe('unode');
    expect(member.model).toBe(modelForRole(ROLE_TEMPLATES[member.roleTemplateKey as keyof typeof ROLE_TEMPLATES], 'unode'));
  }
  expect(await command('startSolo')()).toEqual(members.find(member => member.role === 'solo'));
  expect(picks).not.toHaveBeenCalled();
  expect(panels).toHaveLength(panelCount);
  expect(starts).toEqual([]);
  expect(requests).toEqual([]);
});

it.each([
  ['Claude only', claude, undefined, undefined, 'anthropic', /^claude-/],
  ['Codex only', undefined, codex, undefined, 'codex', CODEX_CLI_DEFAULT_MODEL],
  ['both CLIs', claude, codex, undefined, 'anthropic', /^claude-/],
  ['Roam key only', undefined, undefined, 'ROAM_API_KEY', 'roam', /^deepseek-/],
  ['Unode key with Claude', claude, undefined, 'UNODE_API_KEY', 'unode', /^deepseek-/],
] as const)('uses %s when creating Solo and shows it in Settings', async (_name, claudePath, codexPath, key, providerId, model) => {
  setActivatedDiscoveredPrograms([claudePath, codexPath].filter(file => file !== undefined));
  await set('claudeCliPath', claudePath);
  await set('codexCliPath', codexPath);
  if (key) storeKey(key);
  const solo = await command('startSolo')() as AgentConfig;
  expect(solo.provider.providerId).toBe(providerId);
  expect(solo.model).toEqual(typeof model === 'string' ? model : expect.stringMatching(model));
  await command('openSettings')('providers');
  const panel = panels.filter(panel => panel.viewType === 'unodeSettings').at(-1)!;
  await settled(() => expect(panel.webview.html).toContain(`value="${providerId}" selected`));
  expect(config().inspect('defaultProvider').globalValue).toBeUndefined();
  expect(starts).toEqual([]);
  expect(requests).toEqual([]);
});

it('shows the existing Connect page with Unode primary when nothing is available', async () => {
  await set('workbench.autoOpen', false);
  const fetch = vi.spyOn(globalThis, 'fetch');
  try {
    expect(await command('startSolo')()).toBeUndefined();
    await screen.pump();
    const descendants = (node: any): any[] => (node?.children ?? []).flatMap((child: any) => [child, ...descendants(child)]);
    const buttons = descendants(screen.page().elements.get('transcript')).filter(node => node.dataset?.firstUseAction === 'provider-website');
    expect(buttons.map(node => [node.dataset.connectionId, node.className])).toEqual([['unode', 'fu-button'], ['roam', 'fu-button fu-secondary']]);
    expect(picks).not.toHaveBeenCalled();
    expect(chat.currentState().agents).toEqual([]);
    expect(starts).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

it('honors an explicit keyless connection over a found CLI', async () => {
  await set('claudeCliPath', claude);
  await set('defaultProvider', 'openrouter');
  const solo = await command('startSolo')() as AgentConfig;
  expect(solo.provider.providerId).toBe('openrouter');
  expect(solo.model).toMatch(/^[\w-]+\//);
  expect(config().inspect('defaultProvider').globalValue).toBe('openrouter');
  expect(starts).toEqual([]);
  expect(requests).toEqual([]);
});

it('uses an inherited key and does not ask to set another one', async () => {
  vi.stubEnv('OPENROUTER_API_KEY', 'fixture-inherited-key');
  try {
    changeSecret({ key: secretStorageKey('OPENROUTER_API_KEY') });
    const notices = host.infos.length;
    const solo = await command('startSolo')() as AgentConfig;
    expect(solo.provider.providerId).toBe('openrouter');
    expect(host.infos.slice(notices).some(text => text.includes('Set your provider API key'))).toBe(false);
    expect(requests).toEqual([]);
  } finally {
    vi.stubEnv('OPENROUTER_API_KEY', undefined);
    changeSecret({ key: secretStorageKey('OPENROUTER_API_KEY') });
  }
});

it.each(['createDefaultTeam', 'createTeamPreset'])('prefills and applies the Claude Team connections form from %s', async name => {
  await set('claudeCliPath', claude);
  const picker = {
    items: [] as any[], selectedItems: [] as any[], accept: () => {},
    onDidAccept(fn: () => void) { this.accept = fn; }, onDidHide() {}, onDidTriggerItemButton() {}, hide() {}, dispose() {},
    show() { this.selectedItems = [this.items.find(item => item.action === 'preset')]; this.accept(); },
  };
  const original = host.overrides['vscode.window.createQuickPick'];
  host.overrides['vscode.window.createQuickPick'] = () => picker;
  const existing = panels.length;
  const result = Promise.resolve(command(name)()) as Promise<AgentConfig[]>;
  const form = () => panels.slice(existing).find(panel => panel.viewType === 'unode.teamConnections');
  try {
    await settled(() => expect(form()?.webview.html).toContain('"initial":{"connectionId":"claude-cli"}'));
    await form()?.receive?.({ command: 'save', plan: { connectionId: 'claude-cli', roleConnections: [] } });
    const members = await result;
    expect(members.length).toBeGreaterThan(1);
    expect(members.every(member => member.provider.providerId === 'anthropic' && member.model.startsWith('claude-'))).toBe(true);
    expect(starts).toEqual([]);
    expect(requests).toEqual([]);
  } finally {
    await form()?.receive?.({ command: 'cancel' });
    await result;
    host.overrides['vscode.window.createQuickPick'] = original;
  }
});

it('uses Codex for a new Builder form and a Marketplace agent', async () => {
  await set('codexCliPath', codex);
  await command('openAgentBuilder')();
  const builder = panels.findLast(panel => panel.viewType === 'unodeAgentBuilder')!;
  try {
    await settled(() => expect(builder.webview.html).toContain('<option value="codex" selected>'));
    expect(builder.webview.html).toContain(`const initialModel = "${CODEX_CLI_DEFAULT_MODEL}"`);
    await command('openMarketplace')('agents');
    const marketplace = panels.findLast(panel => panel.viewType === 'unodeMarketplace')!;
    await settled(() => expect(marketplace.webview.html).toContain('senior-dev'));
    await marketplace.receive?.({ command: 'install', action: { kind: 'agent', entryId: 'senior-dev', target: 'current-team' } });
    await settled(() => expect(marketplace.posted, host.warnings.join('\n')).toContainEqual(expect.objectContaining({ command: 'installResult', ok: true })));
    await settled(() => expect(chat.deps.listAgents()).toEqual([expect.objectContaining({ model: CODEX_CLI_DEFAULT_MODEL })]));
    expect(starts).toEqual([]);
    expect(requests).toEqual([]);
  } finally {
    builder.disposeListener?.();
  }
});

it.each(['fixture-gateway-model', ''])('uses the selected custom gateway tier model %j in Agent Builder', async model => {
  await set('defaultProvider', customId);
  await set('modelTiers', { standard: { ...(model ? { [customId]: model } : {}), unode: 'unode-fixture-model' } });
  await command('openAgentBuilder')();
  const builder = panels.findLast(panel => panel.viewType === 'unodeAgentBuilder')!;
  try {
    await settled(() => expect(builder.webview.html).toContain(`<option value="${customId}" selected>`));
    expect(builder.webview.html.match(/const initialModel = "([^"]*)"/)?.[1]).toBe(model);
    expect(requests).toEqual([]);
  } finally {
    builder.disposeListener?.();
  }
});

it('creates Setup Guide Solo on Claude discovered after activation without checking sign-in', async () => {
  setActivatedDiscoveredPrograms([fixtureProgram('claude')]);
  await command('setupGuide')();
  const panel = panels.findLast(panel => panel.viewType === SetupGuidePanel.viewType)!;
  const guide = guidePage(panel);
  await settled(async () => { await guide.pump(); expect(guide.text()).toContain('Claude CLI (default for new agents)'); });
  await guide.click('step', 'team');
  await guide.click('create-solo');
  expect(guide.outcome()).toContain('Created on Claude CLI');
  expect(starts).toEqual([]);
  expect(requests).toEqual([]);
});
