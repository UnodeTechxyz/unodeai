import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
// The key-save flows wait for both profile persistence and the provider view to settle.
vi.setConfig({ testTimeout: 30_000 });

import { CUSTOM_GATEWAY_REGISTRY_FILE_NAME, type CustomGatewayProfileV1, type CustomGatewayRegistryV1 } from '../connections/CustomGatewayProfile';
import { secretStorageKey } from '../secrets/secretStorageKey';
import { SessionManager } from '../session/SessionManager';
import { SettingsPanel } from '../views/SettingsPanel';
import { agent, context, installActivatedExtension, latestUser, replies, sse, textOf, type ModelRequest } from './support/activatedHarness';
import { recordPanels, type RecordedPanel } from './support/setupGuidePage';

// Vitest's 1 s default is too short for a queued turn on a loaded Windows runner (CI run 50561349816).
const settled = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 10_000 });

const endpointBase = 'https://127.0.0.1/v1';
const wrong = 'sk-fixture-rejected';
const right = 'sk-fixture-replacement';
const removalKey = 'sk-fixture-old-key';
const pasted = 'sk-fixture-pasted';
function gateway(opaqueId: string, displayName: string): CustomGatewayProfileV1 {
  return { schemaVersion: 1, connectionId: `custom:${opaqueId}`, displayName, endpointBase, billingKind: 'custom-account',
    state: 'active', revision: 1, secretRef: `custom-gateway:${opaqueId}:${'1'.repeat(32)}` };
}
const replacement = gateway('a'.repeat(32), 'Replacement Gateway');
const removal = gateway('b'.repeat(32), 'Removal Gateway');
function member(id: string, profile: CustomGatewayProfileV1) {
  const modelId = 'gateway-model';
  return { ...agent('senior-dev', id, id, modelId), provider: {
    providerId: profile.connectionId, apiKeySecretName: profile.secretRef!,
  }, route: { routeVersion: 1, kind: 'openai-compatible', connectionId: profile.connectionId, modelId } as const };
}
const keys = new Map([[secretStorageKey(replacement.secretRef!), wrong], [secretStorageKey(removal.secretRef!), removalKey]]);
Object.assign(context.secrets, {
  get: async (name: string) => keys.get(name),
  store: async (name: string, key: string) => { keys.set(name, key); },
  delete: async (name: string) => { keys.delete(name); },
});
const calls: Array<{ body: ModelRequest; authorization?: string }> = [];
const metadata: Array<string | undefined> = [];
const nativeFetch = globalThis.fetch;
let hold: Promise<void> | undefined;
const server = createServer(async (req, res) => {
  const authorization = req.headers.authorization;
  if (req.method === 'GET' && req.url === '/v1/models') {
    metadata.push(authorization);
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[]}');
    return;
  }
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
    res.writeHead(404).end();
    return;
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw) as ModelRequest & { stream?: boolean };
  calls.push({ body, authorization });
  if (authorization === `Bearer ${wrong}`) {
    res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"code":"invalid_api_key"}}');
    return;
  }
  await hold;
  const text = 'Reply to ' + latestUser(body);
  if (body.stream) res.writeHead(200, { 'content-type': 'text/event-stream' }).end(sse({ text }, body.model));
  else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  }));
});

beforeAll(async () => {
  const registry: CustomGatewayRegistryV1 = { schemaVersion: 1, registryRevision: 2,
    profiles: [replacement, removal], tombstones: [], retiredSecretRefs: [] };
  await mkdir(context.globalStorageUri.fsPath, { recursive: true });
  await writeFile(join(context.globalStorageUri.fsPath, CUSTOM_GATEWAY_REGISTRY_FILE_NAME), JSON.stringify(registry));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
});
const panels = recordPanels(host);
let screen: Parameters<Parameters<typeof installActivatedExtension>[1]>[0]['screen'];
installActivatedExtension(host, ready => { screen = ready.screen; }, {
  agents: [member('first', replacement), member('second', replacement), member('stopped', replacement), member('remove', removal)],
});
beforeEach(() => {
  calls.length = 0;
  metadata.length = 0;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== new URL(endpointBase).origin || !['/v1/chat/completions', '/v1/models'].includes(url.pathname)) {
      return new Response('{}', { status: 404 });
    }
    return nativeFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${url.pathname}`, { ...init, redirect: 'error' });
  });
});
afterEach(() => { SettingsPanel.current?.dispose(); vi.restoreAllMocks(); });
afterAll(async () => {
  if (server.listening) await new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
});

async function openGatewaySettings(profile: CustomGatewayProfileV1) {
  await host.commands.get('unode.openSettings')!('providers', profile.connectionId);
  return panels.findLast(item => item.viewType === 'unodeSettings')!;
}

async function keyAction(panel: RecordedPanel, profile: CustomGatewayProfileV1, action: 'saveProviderKey' | 'removeProviderKey', revision: number) {
  await settled(() => {
    expect(panel.webview.html).toMatch(new RegExp(`data-command="${action}" data-provider-action data-provider-revision="${revision}"`));
    expect(panel.webview.html).toContain(`provider:${profile.connectionId}`);
  });
  const clickId = `key-${revision}`;
  await panel.receive?.({ command: 'providerAction', cardId: `provider:${profile.connectionId}`, action, revision, clickId });
  expect(panel.posted).toContainEqual(expect.objectContaining({ command: 'providerActionResult', clickId, kind: 'ok' }));
}

// Carries its own limit: mutation runs allow 5 s by default, too little on a loaded CI runner.
it('recovers from a custom gateway 401 on the next message with the same conversation', async () => {
  const start = vi.spyOn(SessionManager.prototype, 'start');
  await host.commands.get('unode.agentStart')!('first');
  await host.commands.get('unode.agentStart')!('second');
  const manager = start.mock.contexts[0] as SessionManager;
  const firstBackend = manager.getBackend('first');
  const secondBackend = manager.getBackend('second');
  await screen.select('first');
  await screen.send('Original question');
  await settled(() => {
    expect(calls.map(call => call.authorization)).toEqual([`Bearer ${wrong}`]);
    expect(manager.get('first')?.status).toBe('idle');
    expect(replies('first').join(' ')).toContain('The model provider returned an error.');
  });

  host.overrides['vscode.window.showInputBox'] = vi.fn(async () => right);
  await keyAction(await openGatewaySettings(replacement), replacement, 'saveProviderKey', 1);
  expect(metadata).toContain(`Bearer ${right}`);
  expect(calls).toHaveLength(1);
  expect(manager.get('stopped')?.status).toBe('stopped');
  expect(manager.getBackend('stopped')).toBeUndefined();

  let release!: () => void;
  hold = new Promise<void>(resolve => { release = resolve; });
  try {
    await screen.send('Second question');
    await settled(() => expect(calls).toHaveLength(2));
    expect(calls[1].body.messages.some(message => message.role === 'user' && textOf(message.content).includes('Original question'))).toBe(true);
    // A running backend can decline steering. The host then delivers this through its normal inbox.
    vi.spyOn(firstBackend!, 'interject').mockReturnValueOnce(false);
    await screen.send('Queued question');
    expect(calls).toHaveLength(2);
  } finally {
    hold = undefined;
    release();
  }
  await settled(() => expect(replies('first')).toContain('Reply to Queued question'));
  await screen.select('second');
  await screen.send('Another member');
  await settled(() => expect(replies('second')).toContain('Reply to Another member'));
  expect(calls.map(call => [latestUser(call.body), call.authorization])).toEqual([
    ['Original question', `Bearer ${wrong}`], ['Second question', `Bearer ${right}`],
    ['Queued question', `Bearer ${right}`], ['Another member', `Bearer ${right}`],
  ]);
  expect(manager.getBackend('first')).toBe(firstBackend);
  expect(manager.getBackend('second')).toBe(secondBackend);
  expect(start.mock.calls.map(([id]) => id)).toEqual(['first', 'second']);
}, 30_000);

it('refuses the next custom gateway message without a key and recovers after Paste key', async () => {
  const start = vi.spyOn(SessionManager.prototype, 'start');
  await host.commands.get('unode.agentStart')!('remove');
  const manager = start.mock.contexts[0] as SessionManager;
  const backend = manager.getBackend('remove');
  await screen.select('remove');
  await screen.send('Before removal');
  await settled(() => expect(replies('remove')).toContain('Reply to Before removal'));
  expect(calls.map(call => call.authorization)).toEqual([`Bearer ${removalKey}`]);

  host.overrides['vscode.window.showWarningMessage'] = vi.fn(async (message: string) =>
    message.startsWith('Remove the stored key') ? 'Remove key' : undefined);
  await keyAction(await openGatewaySettings(removal), removal, 'removeProviderKey', 1);
  SettingsPanel.current?.dispose();

  // A teammate's message reaches the backend through the inbox without the composer's key check.
  manager['bus'].send('second', 'remove', 'ask.question', { instruction: 'A question from a teammate' });
  await settled(() => expect(replies('remove').join(' ')).toContain(
    `Custom gateway "${removal.displayName}" has no API key. In UnodeAi Settings > Providers, choose Paste key… on its card.`,
  ));

  const page = screen.page();
  const input = page.elements.get('input')!;
  const send = page.elements.get('send')!;
  const repair = page.elements.get('credentialRepair')!;
  const draft = 'While removed';
  await settled(() => expect(repair.hidden).toBe(false));
  expect(send.disabled).toBe(true);
  input.value = draft;
  page.dispatchElementEvent(input, 'input', {});
  await screen.sendBox();
  page.dispatchElementEvent(input, 'keydown', { key: 'Enter', preventDefault() {} });
  expect(page.elements.get('sendStatus')?.textContent).toBe('Add an API key to send this. Your draft is kept.');
  expect(calls).toHaveLength(1);
  expect(metadata).toEqual([]);
  expect(input.value).toBe(draft);
  expect(page.elements.get('credentialRepairText')?.textContent).toBe('Add an API key to send messages with Removal Gateway.');

  const beforeOpen = panels.length;
  host.overrides['vscode.commands.executeCommand'] = (name: string, ...args: unknown[]) =>
    name === 'unode.openSettings' ? host.commands.get(name)?.(...args) : undefined;
  try {
    page.dispatchElementEvent(page.elements.get('credentialRepairAction')!, 'click');
    await screen.pump();
  } finally {
    delete host.overrides['vscode.commands.executeCommand'];
  }
  const panel = panels.slice(beforeOpen).find(item => item.viewType === 'unodeSettings')!;
  await panel.receive?.({ command: 'credentialDisplayReady' });
  expect(panel.posted).toContainEqual({ command: 'focusProvider', providerId: removal.connectionId });
  host.overrides['vscode.window.showInputBox'] = vi.fn(async () => pasted);
  await keyAction(panel, removal, 'saveProviderKey', 2);
  await settled(() => expect(send.disabled).toBe(false));
  expect(calls).toHaveLength(1);
  await screen.sendBox();
  await settled(() => expect(replies('remove')).toContain(`Reply to ${draft}`));
  expect(calls.map(call => latestUser(call.body))).toEqual(['Before removal', draft]);
  expect(calls.map(call => call.authorization)).toEqual([`Bearer ${removalKey}`, `Bearer ${pasted}`]);
  expect(calls[1].body.messages.some(message => textOf(message.content).includes('Reply to Before removal'))).toBe(true);
  expect(manager.getBackend('remove')).toBe(backend);
  expect(start.mock.calls.map(([id]) => id)).toEqual(['remove']);
});
