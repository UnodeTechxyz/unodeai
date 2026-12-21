import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

import { CUSTOM_GATEWAY_REGISTRY_FILE_NAME, type CustomGatewayProfileV1 } from '../connections/CustomGatewayProfile';
import { secretStorageKey } from '../secrets/secretStorageKey';
import { SettingsPanel } from '../views/SettingsPanel';
import { context, installActivatedExtension, type chatScreen, pumpWhile } from './support/activatedHarness';
import { recordPanels } from './support/setupGuidePage';

const gateway: CustomGatewayProfileV1 = {
  schemaVersion: 1, connectionId: `custom:${'a'.repeat(32)}`, displayName: 'Fixture Gateway',
  endpointBase: 'https://fixture.invalid/v1', billingKind: 'custom-account', state: 'active', revision: 1,
  secretRef: `custom-gateway:${'a'.repeat(32)}:${'b'.repeat(32)}`,
};
const unodeSecret = secretStorageKey('UNODE_API_KEY');
const keys = new Map<string, string>([[secretStorageKey(gateway.secretRef!), 'fixture-old-key']]);
Object.assign(context.secrets, {
  get: async (name: string) => keys.get(name),
  store: async (name: string, key: string) => { keys.set(name, key); },
  delete: async (name: string) => { keys.delete(name); },
});
beforeAll(async () => {
  await context.globalState.update('unode.metadataConsentHosts', [{ host: 'www.unodetech.xyz' }, { host: 'fixture.invalid' }]);
  const root = context.globalStorageUri.fsPath;
  await mkdir(root, { recursive: true });
  await writeFile(join(root, CUSTOM_GATEWAY_REGISTRY_FILE_NAME), JSON.stringify({
    schemaVersion: 1, registryRevision: 1, profiles: [gateway], tombstones: [], retiredSecretRefs: [],
  }));
});

const panels = recordPanels(host);
afterEach(() => { SettingsPanel.current?.dispose(); });
let screen: ReturnType<typeof chatScreen>;
installActivatedExtension(host, ready => { screen = ready.screen; }, { agents: [] });

const notice = 'The price coefficient is back to 1 (list price). Change it in Settings > Spend.';
const config = () => vscode.workspace.getConfiguration('unode');
const updateCoefficient = (id: string, before: number | undefined) =>
  config().update('priceMultiplier', before === undefined ? {} : { [id]: before }, vscode.ConfigurationTarget.Global);
const newNotices = (offset: number) => host.infos.slice(offset).filter(text => text === notice);
const command = (id: string) => host.commands.get(id)!;

it('announces the first-use reset after the key save finishes', async () => {
  await updateCoefficient('unode', 0.33);
  const page = screen.page();
  const descendants = (node: any): any[] => (node?.children ?? []).flatMap((child: any) => [child, ...descendants(child)]);
  const action = (name: string, id?: string) => descendants(page.elements.get('transcript')).find(node =>
    node.dataset?.firstUseAction === name && (!id || node.dataset.connectionId === id));
  const paste = () => action('paste-key', 'unode');
  const change = () => action('change-connection');
  await pumpWhile(() => !paste() && !change(), screen.pump, { deadlineMs: 5_000 });
  if (!paste()) page.dispatchElementEvent(change(), 'click');
  await pumpWhile(() => !paste(), screen.pump, { deadlineMs: 5_000 });
  expect(action('choose-project')).toBeUndefined();
  host.overrides['vscode.window.showInputBox'] = async () => 'fixture-first-use-key';
  const offset = host.infos.length;
  let storeStarted = false;
  let finishStore!: () => void;
  const storePending = new Promise<void>(resolve => { finishStore = resolve; });
  const store = context.secrets.store;
  context.secrets.store = async (name, value) => {
    storeStarted = true;
    await storePending;
    await store(name, value);
  };
  try {
    page.dispatchElementEvent(paste(), 'click');
    await pumpWhile(() => !storeStarted, screen.pump, { deadlineMs: 5_000 });
    expect(newNotices(offset)).toEqual([]);
    finishStore();
    await pumpWhile(() => !action('choose-project'), screen.pump, { deadlineMs: 5_000 });
    expect(keys.get(unodeSecret)).toBe('fixture-first-use-key');
    expect(config().get('priceMultiplier')).toEqual({ unode: 1 });
    expect(newNotices(offset)).toEqual([notice]);
  } finally {
    finishStore();
    context.secrets.store = store;
  }
});

it.each(['unode', gateway.connectionId])('announces a reset only after a Settings key save for %s changes the coefficient', async id => {
  const custom = id === gateway.connectionId;
  vi.stubGlobal('fetch', async (url: unknown) => String(url).endsWith('/v1/models')
    ? Response.json({ data: [{ id: 'fixture-model' }] }) : new Response('{}', { status: 404 }));
  if (!custom) keys.set(unodeSecret, 'fixture-stored-key');
  for (const [index, before] of [0.33, 1, undefined].entries()) {
    await command('unode.openSettings')('providers', id);
    const panel = panels.findLast(item => item.viewType === 'unodeSettings')!;
    const revision = custom ? index + 1 : 1;
    await vi.waitFor(() => {
      expect(panel.webview.html).toContain(`provider:${id}`);
      expect(panel.webview.html).toContain(`data-command="saveProviderKey" data-provider-action data-provider-revision="${revision}"`);
    }, { timeout: 5_000 });
    await updateCoefficient(id, before);
    expect(config().get<Record<string, number>>('priceMultiplier')?.[id]).toBe(before);
    const replacement = `fixture-${custom ? 'gateway' : 'unode'}-key-${index}`;
    host.overrides['vscode.window.showInputBox'] = async () => {
      await delay(60);
      return replacement;
    };
    const clickId = `reset-${custom ? 'gateway' : 'unode'}-${index}`;
    const offset = host.infos.length;
    await panel.receive!({ command: 'providerAction', cardId: `provider:${id}`, action: 'saveProviderKey', revision, clickId });
    const result = () => panel.posted.find((message): message is { clickId: string; kind: string } =>
      (message as { clickId?: string }).clickId === clickId && (message as { command?: string }).command === 'providerActionResult');
    await vi.waitFor(() => expect(result()).toBeDefined(), { timeout: 5_000 });
    expect(result()).toMatchObject({ kind: 'ok' });
    expect([...keys.values()]).toContain(replacement);
    expect(config().get('priceMultiplier')).toMatchObject({ [id]: 1 });
    expect(newNotices(offset)).toEqual(before === 0.33 ? [notice] : []);
    SettingsPanel.current?.dispose();
  }
});

it('announces a replacement through Set API Key when a prior coefficient was set', async () => {
  keys.set(unodeSecret, 'fixture-stored-key');
  await updateCoefficient('unode', 0.33);
  host.overrides['vscode.window.showQuickPick'] = vi.fn()
    .mockResolvedValueOnce({ label: 'Unode', secretName: 'UNODE_API_KEY' })
    .mockResolvedValueOnce('Replace the stored value');
  host.overrides['vscode.window.showInputBox'] = async () => {
    await delay(60);
    return 'fixture-command-replacement';
  };
  const offset = host.infos.length;
  await command('unode.setApiKey')();
  expect(keys.get(unodeSecret)).toBe('fixture-command-replacement');
  expect(config().get('priceMultiplier')).toEqual({ unode: 1 });
  expect(newNotices(offset)).toEqual([notice]);
});
