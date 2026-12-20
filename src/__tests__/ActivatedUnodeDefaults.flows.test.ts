import { expect, it, vi } from 'vitest';
const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
import { agent, context, fakeFetch, installActivatedExtension, repositorySettingLayers, requests, workspace } from './support/activatedHarness';
import { recordPanels } from './support/setupGuidePage';
import { readReplySuggestionModel, readTranscriptionDefault, readVoiceDictation } from '../settings/AuthoritySettings';
import { secretStorageKey } from '../secrets/secretStorageKey';
import { SettingsPanel } from '../views/SettingsPanel';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';

vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });
const unodeRef = secretStorageKey('UNODE_API_KEY');
const otherSecrets = new Map<string, string>();
let stored = false;
let keyValue = 'synthetic-key-fixture';
let changed: ((event: { key: string }) => void) | undefined;
Object.assign(context.secrets, {
  get: async (key: string) => key === unodeRef ? stored ? keyValue : undefined : otherSecrets.get(key),
  store: async (key: string, value: string) => {
    if (key === unodeRef) { stored = true; keyValue = value; }
    else otherSecrets.set(key, value);
    changed?.({ key });
  },
  delete: async (key: string) => {
    if (key === unodeRef) stored = false;
    else otherSecrets.delete(key);
    changed?.({ key });
  },
  onDidChange: (fn: typeof changed) => { changed = fn; return { dispose() {} }; },
});
await context.globalState.update('unode.metadataConsentHosts', [{ host: 'www.unodetech.xyz' }]);
const panels = recordPanels(host);
const inherited = agent('senior-dev', 'inherited', 'Inherit member', 'fixture-model');
inherited.mediaModels = { imageGeneration: 'inherit', transcription: 'inherit' };
const explicit = agent('senior-dev', 'explicit', 'Explicit member', 'other-fixture');
explicit.mediaModels = { imageGeneration: 'off', transcription: { connectionId: 'openai', modelId: 'fixture-audio' } };
explicit.publicSearch = 'off';
explicit.autonomyMode = 'review';
installActivatedExtension(host, () => {}, { agents: [inherited, explicit] });

it('offers once only after a successful guided check, and can explicitly reopen without changing existing choices', async () => {
  const getConfig = host.overrides['vscode.workspace.getConfiguration'] as (section?: string) => any;
  const writes: Array<[string, unknown]> = [];
  host.overrides['vscode.workspace.getConfiguration'] = (section?: string) => {
    const original = getConfig(section);
    return { ...original, update: async (key: string, value: unknown, target: unknown) => {
      if (section === 'unode') writes.push([key, target]);
      await original.update(key, value, target);
    } };
  };
  const roster = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
  const originalRoster = JSON.stringify(roster.get('roam.agents'));
  expect(originalRoster).toContain('fixture-model');
  const config = () => (host.overrides['vscode.workspace.getConfiguration'] as (section?: string) => any)('unode');
  await config().update('webAccess', 'off');
  await config().update('imageGenerationConnection', '');
  repositorySettingLayers.workspace.set('unode.voiceDictation', 'unode-realtime');
  expect(readVoiceDictation(config())).toBe('unset');
  await config().update('voiceDictation', 'off');
  expect(readVoiceDictation(config())).toBe('off');
  repositorySettingLayers.workspace.set('unode.transcriptionDefault', { connectionId: 'ignored', modelId: 'ignored' });
  let catalogSuccess = false;
  let staleDuringCheck = false;
  let cancel = true;
  let changeDuringPicker = false;
  const catalog = vi.fn(async (input: unknown, init?: RequestInit) => {
    if (String(input).endsWith('/models')) {
      if (staleDuringCheck) changed?.({ key: unodeRef });
      return new Response(catalogSuccess ? '{"data":[]}' : '{"error":{}}');
    }
    return fakeFetch(input, init);
  });
  vi.stubGlobal('fetch', catalog);
  host.overrides['vscode.window.showInputBox'] = async () => 'synthetic-key-fixture';
  const quickPick = vi.fn(async (items: any[], options: any) => {
    if (options.title === 'Get a Unode key') return items.find(item => item.step === 'paste');
    if (options.title === 'Audio transcription model') {
      if (changeDuringPicker) await config().update('transcriptionDefaultChatAudio', { connectionId: 'other', modelId: 'fixture' });
      return cancel ? undefined : items.find(item => item.method === 'chat-audio');
    }
    return undefined;
  });
  host.overrides['vscode.window.showQuickPick'] = quickPick;
  try {
    await host.commands.get('unode.openSettings')!('providers');
    const panel = panels.find(p => p.viewType === 'unodeSettings')!;
    await vi.waitFor(() => expect(panel.webview.html).toContain('>Get key</button>'));
    let clickNumber = 0;
    const click = (action: string) => panel.receive?.({ command: 'providerAction', action,
      cardId: 'provider:unode', clickId: 'unode-' + ++clickNumber, revision: 1 });
    const section = (key: string) => {
      const latest = (panel.posted as Array<{ command: string; sections?: Array<{ key: string; html: string; version: number }> }>)
        .findLast(message => message.command === 'providerSections');
      return latest?.sections?.find(candidate => candidate.key === key);
    };
    const offered = () => section('defaults-unode');
    const apply = async () => {
      const clickId = 'apply-' + ++clickNumber;
      await panel.receive?.({ command: 'providerAction', action: 'useUnodeDefaults', cardId: 'defaults-unode',
        clickId, revision: offered()?.version ?? 1 });
      return panel.posted.findLast((message: any) => message.clickId === clickId);
    };
    await click('saveProviderKey');
    expect(stored).toBe(true);
    expect(offered()).toBeUndefined();
    catalogSuccess = true;
    staleDuringCheck = true;
    await click('testConnection');
    expect(offered()).toBeUndefined();
    expect(await apply()).toMatchObject({ kind: 'stale' });
    expect(config().inspect('transcriptionDefault').globalValue).toBeUndefined();

    staleDuringCheck = false;
    stored = false;
    changed?.({ key: unodeRef });
    SettingsPanel.refreshCurrent();
    await vi.waitFor(() => expect(section('provider:unode')?.html).toContain('>Get key</button>'));
    const beforeGuide = catalog.mock.calls.filter(([input]) => String(input).endsWith('/models')).length;
    await click('getProviderKey');
    expect(catalog.mock.calls.filter(([input]) => String(input).endsWith('/models'))).toHaveLength(beforeGuide + 1);
    await vi.waitFor(() => expect(offered()?.html).toContain('Use Unode where nothing is chosen'));
    expect(await apply()).toMatchObject({ kind: 'cancelled', text: 'Cancelled.' });
    expect(config().inspect('transcriptionDefault').globalValue).toBeUndefined();
    cancel = false;
    changeDuringPicker = true;
    expect(await apply()).toMatchObject({ text: expect.stringContaining('Kept your choices') });
    expect(config().inspect('transcriptionDefault').globalValue).toBeUndefined();
    expect(config().inspect('transcriptionDefaultChatAudio').globalValue).toEqual({ connectionId: 'other', modelId: 'fixture' });
    await config().update('transcriptionDefaultChatAudio', undefined);
    changeDuringPicker = false;
    const beforeApply = writes.length;
    expect(await apply()).toMatchObject({ kind: 'ok', text: expect.stringContaining('Saved: File transcription.') });
    expect(writes.slice(beforeApply)).toEqual([['transcriptionDefaultChatAudio', 1], ['transcriptionDefault', 1]]);
    expect(JSON.stringify(roster.get('roam.agents'))).toBe(originalRoster);
    expect(config().inspect('transcriptionDefault').globalValue).toEqual({ connectionId: 'unode', modelId: 'gemini-4-neon' });
    expect(config().inspect('defaultProvider').globalValue).toBeUndefined();
    expect(config().inspect('imageGenerationConnection').globalValue).toBe('');
    expect(config().inspect('webAccess').globalValue).toBe('off');
    expect(readVoiceDictation(config())).toBe('off');
    expect(config().inspect('transcriptionDefault').workspaceValue).toEqual({ connectionId: 'ignored', modelId: 'ignored' });
    const beforeReopen = { picks: quickPick.mock.calls.length, writes: writes.length };
    expect(await apply()).toMatchObject({ kind: 'no-change', text: expect.stringContaining('Kept your choices: Image generation.') });
    expect(quickPick).toHaveBeenCalledTimes(beforeReopen.picks);
    expect(writes).toHaveLength(beforeReopen.writes);
    expect(catalog.mock.calls.filter(([input]) => String(input).endsWith('/models'))).toHaveLength(beforeGuide + 1);

    await config().update('transcriptionDefaultChatAudio', undefined);
    await config().update('transcriptionDefault', undefined);
    SettingsPanel.refreshCurrent();
    await vi.waitFor(() => expect(section('default:transcription')?.html).toContain('Not chosen'));
    await panel.receive?.({ command: 'providerAction', action: 'saveNewWorkDefault', cardId: 'default:transcription',
      clickId: 'explicit-none', value: 'off', revision: section('default:transcription')!.version });
    expect.soft(panel.posted.findLast((message: any) => message.clickId === 'explicit-none'))
      .toMatchObject({ kind: 'ok', text: 'Saved.' });
    const beforeKeepNone = { picks: quickPick.mock.calls.length, writes: writes.length };
    expect(await apply()).toMatchObject({ kind: 'no-change', text: expect.stringContaining('File transcription.') });
    expect(quickPick).toHaveBeenCalledTimes(beforeKeepNone.picks);
    expect(writes).toHaveLength(beforeKeepNone.writes);
    expect(config().inspect('transcriptionDefault').globalValue).toBe('');
    keyValue = 'a-new-key-in-another-window';
    expect(await apply()).toMatchObject({ kind: 'denied', text: 'Test the current Unode key above first.' });
    await vi.waitFor(() => expect(offered()).toBeUndefined());
    expect(requests).toHaveLength(0);
  } finally {
    host.overrides['vscode.workspace.getConfiguration'] = getConfig;
    vi.stubGlobal('fetch', fakeFetch);
    repositorySettingLayers.workspace.delete('unode.voiceDictation');
    repositorySettingLayers.workspace.delete('unode.transcriptionDefault');
  }
});


it('replaces a discounted key at list price and edits only its coefficient from Spend', async () => {
  const configuration = (await import('vscode')).workspace.getConfiguration('unode');
  await configuration.update('priceMultiplier', { unode: 0.25, roam: 0.4 });
  stored = true;
  keyValue = 'old-discounted-key';
  const models = vi.fn(async () => new Response('{"data":[]}'));
  vi.stubGlobal('fetch', (input: unknown, init?: RequestInit) =>
    String(input).endsWith('/models') ? models() : fakeFetch(input, init));
  const inputKey = 'vscode.window.showInputBox';
  const warningKey = 'vscode.window.showWarningMessage';
  const inputBefore = host.overrides[inputKey];
  const warningBefore = host.overrides[warningKey];
  const input = vi.fn(async (_options: { title: string; prompt?: string }) => 'replacement-key');
  host.overrides[inputKey] = input;
  await host.commands.get('unode.openSettings')!('providers');
  const panel = panels.filter(p => p.viewType === 'unodeSettings').at(-1)!;
  const result = (id: string) => panel.posted.findLast((msg: any) => msg.clickId === id);
  try {
    await vi.waitFor(() => expect(JSON.stringify(panel.posted) + panel.webview.html).toContain('Replace key'));
    const click = (action: string, clickId: string) => panel.receive?.({
      command: 'providerAction', cardId: 'provider:unode', action, clickId, revision: 1,
    });
    await click('saveProviderKey', 'replace-list');
    expect(input.mock.calls.map(([options]) => options.title)).toEqual(['UnodeAi – Set key for Unode']);
    expect(keyValue).toBe('replacement-key');
    expect(result('replace-list')).toMatchObject({ kind: 'ok', text: 'Saved. Works - 0 models.' });
    expect(models).toHaveBeenCalledOnce();
    expect(configuration.inspect('priceMultiplier')?.globalValue).toEqual({ unode: 1, roam: 0.4 });

    await host.commands.get('unode.openSettings')!('spend');
    await vi.waitFor(() => expect(panel.webview.html).toContain('1 (list price)'));
    const edit = () => panel.receive?.({ command: 'editPriceCoefficient', providerId: 'unode', revision: 1 });
    input.mockResolvedValueOnce(undefined as never).mockResolvedValueOnce('0');
    await edit();
    expect(panel.posted.at(-1)).toMatchObject({ command: 'priceCoefficientResult', text: 'Cancelled.', coefficient: 1 });
    expect(input.mock.calls.at(-1)?.[0].prompt).toBe('Estimate multiplier: 1 full, 0.5 half, 0 free.');
    expect(panel.webview.html).toContain('title="Estimate multiplier: 1 full, 0.5 half, 0 free.">Price coefficients');
    await edit();
    expect(panel.posted.at(-1)).toMatchObject({ command: 'priceCoefficientResult', text: 'Price coefficient saved.', coefficient: 0 });
    expect(configuration.inspect('priceMultiplier')?.globalValue).toEqual({ unode: 0, roam: 0.4 });

    const confirm = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce('Remove key');
    host.overrides[warningKey] = confirm;
    await click('removeProviderKey', 'cancel-remove');
    expect(result('cancel-remove')).toMatchObject({ text: 'Cancelled.' });
    expect(stored).toBe(true);
    await click('removeProviderKey', 'remove-key');
    expect(confirm).toHaveBeenLastCalledWith('Remove the stored key for Unode?', { modal: true }, 'Keep key', 'Remove key');
    expect(result('remove-key')).toMatchObject({ text: 'Key removed.' });
    expect(stored).toBe(false);
    await host.commands.get('unode.openSettings')!('account');
    SettingsPanel.refreshCurrent();
    await vi.waitFor(() => expect(panel.webview.html).toContain('Connect an API key'));
    input.mockResolvedValueOnce(undefined as never);
    await panel.receive?.({ command: 'setKey', secretName: 'UNODE_API_KEY' });
    expect(input.mock.lastCall?.[0].title).toBe('UnodeAi – Set key for Unode');
    expect(stored).toBe(false);
  } finally {
    host.overrides[inputKey] = inputBefore;
    host.overrides[warningKey] = warningBefore;
    vi.stubGlobal('fetch', fakeFetch);
    await configuration.update('priceMultiplier', undefined);
    panel.disposeListener?.();
  }
});


const chatBinding = { connectionId: 'unode', modelId: 'gemini-4-neon' };
const endpointBinding = { connectionId: 'unode', modelId: 'gpt-transcribe' };
it.each([
  { name: 'Transcription None', id: 'transcription', value: 'off', initial: null, model: undefined, label: 'None', help: 'No transcription.' },
  { name: 'a transcription endpoint model', id: 'transcription', value: JSON.stringify(['unode', 'gpt-transcribe', '']),
    initial: chatBinding, model: endpointBinding, help: 'Speech-to-text service.' },
  { name: 'Reply suggestions Off', id: 'replies', value: 'off', initial: { connectionId: 'unode', modelId: 'fixture' },
    model: undefined, label: 'Off', help: 'No suggestions.' },
])('persists $name through a fresh configuration read', async ({ id, value, initial, model, label, help }) => {
  const { workspace } = await import('vscode');
  const config = () => workspace.getConfiguration('unode');
  const key = id === 'transcription' ? 'transcriptionDefault' : 'replySuggestions.model';
  const chatKey = 'transcriptionDefaultChatAudio';
  const previous = config().inspect(key)?.globalValue;
  const previousChat = config().inspect(chatKey)?.globalValue;
  await config().update(key, initial);
  if (id === 'transcription') await config().update(chatKey, initial);
  stored = true;
  changed?.({ key: unodeRef });
  await host.commands.get('unode.openSettings')!('providers');
  let panel = panels.filter(item => item.viewType === 'unodeSettings').at(-1)!;
  const cardId = 'default:' + id;
  const section = () => (panel.posted as any[]).findLast(message => message.command === 'providerSections')
    ?.sections.find((item: any) => item.key === cardId);
  try {
    await vi.waitFor(() => expect(panel.webview.html).toContain(`data-provider-section="${cardId}"`));
    await panel.receive?.({ command: 'providersReady' });
    expect(section()?.html).toContain('data-saved-value=');
    if (initial === null) expect(section()?.html).toContain('>Not chosen</option>');
    await panel.receive?.({ command: 'providerAction', action: 'saveNewWorkDefault', cardId,
      value, revision: section().version, clickId: 'persist-default' });
    expect(panel.posted.findLast((message: any) => message.clickId === 'persist-default'))
      .toMatchObject({ kind: 'ok', text: 'Saved.' });
    const fresh = config();
    expect(fresh.inspect(key)?.globalValue).toEqual(model ?? '');
    if (id === 'transcription') {
      expect(fresh.inspect(chatKey)?.globalValue).toBeUndefined();
      expect(readTranscriptionDefault(fresh)).toEqual(model);
    } else {
      expect(readReplySuggestionModel(fresh)).toBeUndefined();
    }
    panel.disposeListener?.();
    await host.commands.get('unode.openSettings')!('providers');
    panel = panels.filter(item => item.viewType === 'unodeSettings').at(-1)!;
    await vi.waitFor(() => expect(panel.webview.html).toContain(`data-provider-section="${cardId}"`));
    await panel.receive?.({ command: 'providersReady' });
    expect(section()?.html).toContain(`title="${help}"`);
    expect(section()?.html).toContain(`data-default-hint>${help}</p>`);
    if (label) expect(section()?.html).toContain(`<option value="off" selected data-help="${help}">${label}</option>`);
    else expect(section()?.html).toMatch(/<option [^>]* selected data-help="Speech-to-text service\."[^>]*>[^<]*gpt-transcribe<\/option>/);
  } finally {
    panel.disposeListener?.();
    await config().update(key, previous);
    if (id === 'transcription') await config().update(chatKey, previousChat);
    stored = false;
    changed?.({ key: unodeRef });
  }
});

it('saves each Group C control through User Settings and rolls back image changes on a failed save', async () => {
  const getConfig = host.overrides['vscode.workspace.getConfiguration'] as (section?: string) => any;
  const inputKey = 'vscode.window.showInputBox';
  const oldInput = host.overrides[inputKey];
  const oldInfo = host.overrides['vscode.window.showInformationMessage'];
  const originalConfig = getConfig('unode');
  const previous = new Map<string, unknown>();
  const keys = ['defaultProvider', 'voiceDictation', 'imageGenerationConnection', 'imageGenerationModel',
    'transcriptionDefault', 'transcriptionDefaultChatAudio', 'replySuggestions.model'];
  for (const key of keys) previous.set(key, originalConfig.inspect(key)?.globalValue);
  const writes: Array<{ key: string; target: unknown }> = [];
  let failImage = true;
  host.overrides['vscode.workspace.getConfiguration'] = (section?: string) => {
    const config = getConfig(section);
    return { ...config, update: async (key: string, value: unknown, target: unknown) => {
      if (section === 'unode') {
        writes.push({ key, target });
        if (key === 'imageGenerationConnection' && failImage) throw Error('Fixture image write failed');
      }
      await config.update(key, value, target);
    } };
  };
  const localFetch = vi.fn(fakeFetch);
  vi.stubGlobal('fetch', localFetch);
  stored = true;
  keyValue = 'fixture-for-default-models';
  changed?.({ key: unodeRef });
  try {
    await host.commands.get('unode.openSettings')!('providers');
    const panel = panels.filter(item => item.viewType === 'unodeSettings').at(-1)!;
    let click = 0;
    await vi.waitFor(() => expect(panel.webview.html).toContain('<h3 id="new-work-heading">Defaults</h3>'));
    const section = (id: string) => (panel.posted as any[]).findLast(message => message.command === 'providerSections')
      ?.sections.find((item: any) => item.key === 'default:' + id);
    const change = async (id: string, value: string) => {
      const clickId = 'choice-' + ++click;
      await panel.receive?.({ command: 'providerAction', action: 'saveNewWorkDefault', cardId: 'default:' + id,
        value, revision: section(id)?.version ?? 1, clickId });
      return panel.posted.findLast((message: any) => message.clickId === clickId);
    };
    const value = (key: string) => originalConfig.inspect(key)?.globalValue;
    await originalConfig.update('imageGenerationModel', 'previous-image-fixture');
    SettingsPanel.refreshCurrent();
    await vi.waitFor(() => expect(section('image')?.html).toContain('Unode · gpt-image-2'));
    const image = JSON.stringify(['unode', 'gpt-image-2', '']);
    expect(await change('image', image)).toMatchObject({ kind: 'error', text: 'Could not save this setting.' });
    expect(value('imageGenerationModel')).toBe('previous-image-fixture');
    failImage = false;
    expect(await change('image', image)).toMatchObject({ kind: 'ok', text: 'Saved.' });
    expect(value('imageGenerationModel')).toBe('gpt-image-2');
    expect(value('imageGenerationConnection')).toBe('unode');
    expect(await change('image', 'off')).toMatchObject({ kind: 'ok' });
    expect(value('imageGenerationConnection')).toBe('');

    const transcription = JSON.stringify(['unode', 'gemini-4-neon', 'chat-audio']);
    expect(await change('transcription', transcription)).toMatchObject({ kind: 'ok' });
    expect(value('transcriptionDefault')).toEqual({ connectionId: 'unode', modelId: 'gemini-4-neon' });
    expect(value('transcriptionDefaultChatAudio')).toEqual(value('transcriptionDefault'));
    expect(await change('transcription', 'off')).toMatchObject({ kind: 'ok' });
    expect(value('transcriptionDefault')).toBe('');
    expect(value('transcriptionDefaultChatAudio')).toBeUndefined();

    host.overrides[inputKey] = vi.fn(async () => 'fixture/exact-model');
    expect(await change('replies', 'pick:unode')).toMatchObject({ kind: 'ok' });
    expect(value('replySuggestions.model')).toEqual({ connectionId: 'unode', modelId: 'fixture/exact-model' });
    expect(await change('replies', 'off')).toMatchObject({ kind: 'ok' });
    expect(value('replySuggestions.model')).toBe('');
    expect(await change('replies', 'pick:claude-cli')).toMatchObject({ kind: 'stale' });

    expect(await change('voice', 'unode-realtime')).toMatchObject({ kind: 'ok' });
    expect(readVoiceDictation(originalConfig)).toBe('unode-realtime');
    expect(await change('voice', 'off')).toMatchObject({ kind: 'ok' });
    expect(await change('agents', 'anthropic')).toMatchObject({ kind: 'ok' });
    expect(value('defaultProvider')).toBe('claude-cli');
    expect(await change('agents', 'roam')).toMatchObject({ text: 'No key yet - add one above.' });
    expect(value('defaultProvider')).toBe('roam');

    const customInput = vi.fn().mockResolvedValueOnce('Fixture Gateway').mockResolvedValueOnce('https://fixture.invalid/v1')
      .mockResolvedValueOnce('fixture-custom-key');
    host.overrides[inputKey] = customInput;
    const confirmGateway = vi.fn().mockResolvedValue('Create gateway');
    host.overrides['vscode.window.showInformationMessage'] = confirmGateway;
    await panel.receive?.({ command: 'providerAction', action: 'addCustomGateway', cardId: 'add-gateway', revision: 0, clickId: 'add-fixture' });
    expect(panel.posted.findLast((message: any) => message.clickId === 'add-fixture')).toMatchObject({ kind: 'ok' });
    expect(confirmGateway).toHaveBeenCalledWith(expect.stringContaining('Create Fixture Gateway at'), expect.objectContaining({
      detail: 'Saving sends nothing and allows no background requests. Models, balances and other metadata load only when you ask. Not tested yet. Click Test after saving.',
    }), 'Not now', 'Create gateway');
    expect(customInput).toHaveBeenNthCalledWith(2, expect.objectContaining({
      prompt: 'API address, usually ending in /v1. https only.', placeHolder: 'https://api.example.com/v1',
    }));
    const findCustom = () => section('agents')?.html.match(/<option value="(custom:[^"]+)"[^>]*>Fixture Gateway<\/option>/)?.[1];
    await vi.waitFor(() => expect(findCustom()).toBeTruthy());
    const custom = findCustom()!;
    expect(await change('agents', custom)).toMatchObject({ kind: 'ok' });
    expect(value('defaultProvider')).toBe(custom);
    host.overrides[inputKey] = vi.fn().mockResolvedValueOnce('fixture/custom-replies');
    expect(await change('replies', 'pick:' + custom)).toMatchObject({ kind: 'ok' });
    expect(value('replySuggestions.model')).toEqual({ connectionId: custom, modelId: 'fixture/custom-replies' });
    expect(writes.length).toBeGreaterThan(10);
    expect(writes.every(write => write.target === 1)).toBe(true);
    expect(localFetch.mock.calls.filter(([url]) => String(url).endsWith('/models'))).toHaveLength(0);
    expect(requests).toHaveLength(0);
    panel.disposeListener?.();
  } finally {
    host.overrides['vscode.workspace.getConfiguration'] = getConfig;
    host.overrides[inputKey] = oldInput;
    host.overrides['vscode.window.showInformationMessage'] = oldInfo;
    for (const [key, value] of previous) await originalConfig.update(key, value);
    stored = false;
    changed?.({ key: unodeRef });
    vi.stubGlobal('fetch', fakeFetch);
  }
});
