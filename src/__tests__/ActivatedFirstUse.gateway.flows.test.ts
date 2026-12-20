import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.mock('../host/postWriteDiagnosticsSettle', () => ({ POST_WRITE_DIAGNOSTICS_SETTLE_MS: 0 }));

import * as dialogs from '../dialogs';
import { FIRST_USE_SUGGESTIONS } from '../firstUse/FirstUseController';
import { secretStorageKey } from '../secrets/secretStorageKey';
import { SessionManager } from '../session/SessionManager';
import { ChatViewProvider } from '../views/ChatViewProvider';
import { base, context, installActivatedExtension, latestUser, pumpWhile, sse, textOf, type ModelRequest } from './support/activatedHarness';
import { recordedChatScreen, recordPanels } from './support/setupGuidePage';

vi.setConfig({ testTimeout: 60_000 });

const panels = recordPanels(host);
const commands: unknown[][] = [];
host.overrides['vscode.commands.executeCommand'] = (name: string, ...args: unknown[]) => {
  commands.push([name, ...args]);
  return host.commands.get(name)?.(...args);
};
const openExternal = vi.fn(async (_uri: { toString(): string }) => true);
host.overrides['vscode.env.openExternal'] = openExternal;
// The shared VS Code stub represents parsed URIs as files. Preserve the scheme and query for external links.
const fixtureUri = host.overrides['vscode.Uri'] as { parse: (value: string) => unknown };
const parseFile = fixtureUri.parse;
fixtureUri.parse = value => value.startsWith('https://') ? new URL(value) : parseFile(value);
const keys = new Map<string, string>();
const secretListeners = new Set<(event: { key: string }) => void>();
Object.assign(context.secrets, {
  get: async (name: string) => keys.get(name),
  store: async (name: string, value: string) => {
    keys.set(name, value);
    for (const listener of secretListeners) listener({ key: name });
  },
  onDidChange: (listener: (event: { key: string }) => void) => {
    secretListeners.add(listener);
    return { dispose: () => secretListeners.delete(listener) };
  },
});
context.globalStorageUri.fsPath = join(base, 'global');

const rejectedKey = 'sk-invented-rejected';
const acceptedKey = 'sk-invented-accepted';
const recoveredReply = 'The Project Manager can reply again.';
const httpCalls: Array<{ body: ModelRequest; authorization?: string }> = [];
const modelChecks: Array<string | undefined> = [];
let refusal: { status: number; code: string };
const server = createServer(async (req, res) => {
  const authorization = req.headers.authorization;
  if (req.method === 'GET' && req.url === '/v1/models') {
    modelChecks.push(authorization);
    res.writeHead(authorization === `Bearer ${acceptedKey}` ? 200 : 401, { 'content-type': 'application/json' })
      .end('{"data":[]}');
    return;
  }
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
    res.writeHead(404).end();
    return;
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw) as ModelRequest & { stream?: boolean };
  httpCalls.push({ body, authorization });
  if (authorization === `Bearer ${acceptedKey}`) {
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(sse({ text: recoveredReply }, body.model));
    } else {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: recoveredReply }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }));
    }
    return;
  }
  res.writeHead(refusal.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: refusal.code } }));
});
const nativeFetch = globalThis.fetch;
let gateway: string;
let chat!: ChatViewProvider;
let screen: ReturnType<typeof recordedChatScreen>;
installActivatedExtension(host, ready => { chat = ready.chatProvider; }, { agents: [] });

beforeAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  gateway = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  if (server.listening) await new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
});

// Preserve the production provider identity and contain actual HTTP at the fetch boundary.
const fetchGateway = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.origin === 'https://www.unodetech.xyz' && ['/v1/chat/completions', '/v1/models'].includes(url.pathname)) {
    return nativeFetch(gateway + url.pathname, { ...init, redirect: 'error' });
  }
  return new Response('{}', { status: 404 });
});

const descendants = (node: any): any[] => (node?.children ?? []).flatMap((child: any) => [child, ...descendants(child)]);
const page = () => screen.page();
const transcript = () => descendants(page().elements.get('transcript'));
const action = (name: string, provider?: string) => transcript().find(node => node.type === 'button'
  && node.dataset.firstUseAction === name && (!provider || node.dataset.connectionId === provider));
async function click(button: any) {
  expect(button).toBeDefined();
  expect(button.disabled).toBeFalsy();
  page().dispatchElementEvent(button, 'click');
  await screen.pump();
}

beforeEach(async () => {
  for (const agent of chat.currentState().agents) await host.commands.get('unode.agentRemove')!(agent.id);
  keys.clear();
  chat.refresh();
  const findWorkbench = () => panels.find(panel => panel.viewType === ChatViewProvider.workbenchViewType);
  await vi.waitFor(() => expect(findWorkbench()).toBeDefined(), { timeout: 10_000 });
  const workbench = findWorkbench();
  expect(workbench).toBeDefined();
  screen ??= recordedChatScreen(workbench!);
  await pumpWhile(() => !action('paste-key', 'unode') && !action('change-connection'), screen.pump, { deadlineMs: 10_000 });
  if (!action('paste-key', 'unode')) await click(action('change-connection'));
  await pumpWhile(() => !action('paste-key', 'unode'), screen.pump, { deadlineMs: 10_000 });
  commands.length = 0;
  openExternal.mockClear();
  httpCalls.length = 0;
  modelChecks.length = 0;
  fetchGateway.mockClear();
  vi.stubGlobal('fetch', fetchGateway);
});
afterEach(() => {
  panels.findLast(panel => panel.viewType === 'unodeSettings' && panel.disposeListener)?.disposeListener?.();
  vi.restoreAllMocks();
});

it.each([
  ['unode', 'Unode', 'https://www.unodetech.xyz/register'],
  ['roam', 'Roam', 'https://ai.weroam.xyz/register?lang=en'],
])('opens the exact %s signup address and shows the paste card without waiting for the browser question', async (id, name, url) => {
  const pasteButton = () => transcript().find(node => node.type === 'button'
    && node.textContent === `Paste ${name} key` && node.dataset.connectionId === id);
  let finishOpening!: (opened: boolean) => void;
  openExternal.mockReturnValueOnce(new Promise(resolve => { finishOpening = resolve; }));
  try {
    const button = action('provider-website', id);
    expect(button).toBeDefined();
    page().dispatchElementEvent(button, 'click');
    page().dispatchElementEvent(button, 'click');
    await pumpWhile(() => openExternal.mock.calls.length === 0, screen.pump, { deadlineMs: 10_000 });
    expect(openExternal.mock.calls.map(([uri]) => uri.toString())).toEqual([url]);
    await pumpWhile(() => !pasteButton(), screen.pump, { deadlineMs: 10_000 });
    expect(screen.transcript()).toContain(name);
  } finally {
    finishOpening(true);
  }
  await screen.pump();
  expect(pasteButton()).toBeDefined();
  expect(screen.transcript()).toContain('The provider’s website is open.');
  expect(fetchGateway).not.toHaveBeenCalled();
});

// Dismiss the profile-wide ready strip in the last case, after checking it for both 403 responses.
it.each([
  [403, 'insufficient_user_quota', 'Unode reports insufficient account funds.', 'Add funds'],
  [403, 'access_denied', 'The gateway denied access. Contact your gateway administrator.', 'Open provider settings'],
  [403, 'pre_consume_token_quota_failed', 'This Unode key has too little quota left. Raise its limit or use another key.', 'Open key page'],
  [401, 'token_quota_exhausted', 'This Unode key has too little quota left. Raise its limit or use another key.', 'Open key page'],
  [401, 'invalid_api_key', 'Unode rejected the key.', 'Replace key'],
] as const)('starts one team for Unode %i %s and shows "%s" with %s', async (status, code, notice, label) => {
  refusal = { status, code };
  const prompt = vi.fn(async () => rejectedKey);
  host.overrides['vscode.window.showInputBox'] = prompt;
  await click(action('paste-key', 'unode'));
  await pumpWhile(() => !action('choose-project'), screen.pump, { deadlineMs: 10_000 });
  expect(prompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ password: true }));
  expect(keys.get(secretStorageKey('UNODE_API_KEY'))).toBe(rejectedKey);
  expect(fetchGateway).not.toHaveBeenCalled();
  expect(chat.currentState().agents).toEqual([]);

  await click(action('choose-project'));
  await pumpWhile(() => !action('start-team'), screen.pump);
  expect(screen.transcript()).toContain(FIRST_USE_SUGGESTIONS[0]);
  expect(fetchGateway).not.toHaveBeenCalled();
  const create = vi.spyOn(dialogs, 'instantiateTeam');
  const admit = vi.spyOn(chat, 'admitFirstUseTask');
  const start = vi.spyOn(SessionManager.prototype, 'start');
  await click(action('start-team'));
  await pumpWhile(() => !transcript().some(node => node.className === 'fu-gateway'), screen.pump,
    { detail: () => screen.transcript() });

  const agents = chat.currentState().agents;
  expect(agents.map(agent => agent.role).sort()).toEqual(['custom', 'pm', 'reviewer', 'solo']);
  const pm = agents.find(agent => agent.role === 'pm')!;
  expect(create).toHaveBeenCalledTimes(1);
  expect(admit).toHaveBeenCalledExactlyOnceWith(pm.id, FIRST_USE_SUGGESTIONS[0], expect.stringMatching(/^first-use:/));
  expect(chat.currentState().selectedAgentId).toBe(pm.id);
  expect(start.mock.calls.map(([id]) => id)).toEqual([pm.id]);
  expect(httpCalls.map(call => [latestUser(call.body), call.authorization])).toEqual([
    [expect.stringContaining(FIRST_USE_SUGGESTIONS[0]), `Bearer ${rejectedKey}`],
  ]);
  const strip = () => page().elements.get('firstUseReady');
  expect(strip()?.hidden).toBe(false);
  expect(descendants(strip()).some(node => node.textContent === 'Your team is ready.')).toBe(true);
  const repairs = transcript().filter(node => node.className === 'fu-gateway');
  expect(repairs).toHaveLength(1);
  expect(descendants(repairs[0]).some(node => node.textContent === notice)).toBe(true);
  expect(openExternal).not.toHaveBeenCalled();
  expect(commands.filter(([name]) => name === 'unode.openSettings')).toEqual([]);
  await click(descendants(repairs[0]).find(node => node.type === 'button' && node.textContent === label));

  if (label === 'Add funds' || label === 'Open key page') {
    const page = label === 'Add funds' ? 'topup' : 'token';
    expect(openExternal.mock.calls.map(([uri]) => uri.toString())).toEqual([`https://www.unodetech.xyz/console/${page}`]);
    expect(commands.filter(([name]) => name === 'unode.openSettings')).toEqual([]);
    return;
  }
  expect(openExternal).not.toHaveBeenCalled();
  expect(commands.filter(([name]) => name === 'unode.openSettings')).toEqual([['unode.openSettings', 'providers', 'unode']]);
  const settings = panels.findLast(panel => panel.viewType === 'unodeSettings');
  expect(settings).toBeDefined();
  await settings!.receive?.({ command: 'credentialDisplayReady' });
  expect(settings!.posted).toContainEqual({ command: 'focusProvider', providerId: 'unode' });
  if (label !== 'Replace key') return;

  prompt.mockResolvedValue(acceptedKey);
  await settings!.receive?.({ command: 'providerAction', cardId: 'provider:unode', action: 'saveProviderKey',
    clickId: 'replace-after-401', revision: 1 });
  expect(settings!.posted).toContainEqual(expect.objectContaining({
    clickId: 'replace-after-401', kind: 'ok', text: 'Saved. Works - 0 models.',
  }));
  expect(modelChecks).toEqual([`Bearer ${acceptedKey}`]);
  expect(httpCalls).toHaveLength(1);

  const followUp = 'Summarise the project in one sentence.';
  const input = page().elements.get('input') as any;
  input.value = followUp;
  page().dispatchElementEvent(input, 'input');
  await screen.sendBox();
  await pumpWhile(() => httpCalls.length < 2, screen.pump, { detail: () => screen.transcript() });
  expect(latestUser(httpCalls[1].body)).toContain(followUp);
  expect(httpCalls[1].authorization).toBe(`Bearer ${acceptedKey}`);
  expect(httpCalls[1].body.messages.some(message => message.role === 'user'
    && textOf(message.content).includes(FIRST_USE_SUGGESTIONS[0]))).toBe(true);
  await pumpWhile(() => !screen.transcript().includes('A reply was delivered'), screen.pump);
  expect(JSON.stringify(chat.exportSelected()?.messages)).toContain(recoveredReply);
  expect(httpCalls).toHaveLength(2);
  expect(start.mock.calls.map(([id]) => id)).toEqual([pm.id]);
  expect(chat.currentState().selectedAgentId).toBe(pm.id);

  await click(descendants(strip()).find(node => node.textContent === 'Got it'));
  await pumpWhile(() => strip()?.hidden !== true, screen.pump);
  expect(context.globalState.get('unode.firstUseReadySeen')).toBe(true);
  const workbench = panels.find(panel => panel.viewType === ChatViewProvider.workbenchViewType)!;
  screen = recordedChatScreen(workbench);
  await screen.pump();
  expect(strip()?.hidden).toBe(true);
});
