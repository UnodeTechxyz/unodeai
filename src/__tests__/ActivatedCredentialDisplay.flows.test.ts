import { expect, it, vi } from 'vitest';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.mock('../host/postWriteDiagnosticsSettle', () => ({ POST_WRITE_DIAGNOSTICS_SETTLE_MS: 0 }));
import { agent, chatScreen, context, installActivatedExtension, requests, scripts } from './support/activatedHarness';
import { recordPanels } from './support/setupGuidePage';
import { secretStorageKey } from '../secrets/secretStorageKey';
import { SettingsPanel } from '../views/SettingsPanel';
import { SessionManager } from '../session/SessionManager';
import { BalanceService } from '../models/BalanceService';
import type { ChatViewProvider } from '../views/ChatViewProvider';
import { bootWebviewScript } from '../views/__tests__/support/webviewBoot';

vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });
const first = 'fake-' + 'invented-active'.repeat(5) + '-one';
const second = 'next-' + 'invented-replacement'.repeat(5) + '-two';
const ref = secretStorageKey('OPENAI_API_KEY');
let configured: string | undefined = first;
const unodeRef = secretStorageKey('UNODE_API_KEY');
let unodeKey: string | undefined;
await context.globalState.update('unode.metadataConsentHosts', [{ host: 'www.unodetech.xyz' }]);
const secretListeners = new Set<(event: { key: string }) => void>();
const secretChanged = (event: { key: string }) => { for (const listener of secretListeners) listener(event); };
Object.assign(context.secrets, {
  get: async (key: string) => key === ref ? configured : key === unodeRef ? unodeKey : undefined,
  onDidChange: (listener: (event: { key: string }) => void) => {
    secretListeners.add(listener);
    return { dispose: () => secretListeners.delete(listener) };
  },
});
const logs: string[] = [];
const log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
host.overrides['vscode.window.createOutputChannel'] = () => ({ append: log, appendLine: log, trace: log, debug: log, info: log, warn: log, error: log,
  show() {}, hide() {}, clear() {}, dispose() {} });
const panels = recordPanels(host);
let chat: ChatViewProvider;
installActivatedExtension(host, ({ chatProvider }) => { chat = chatProvider; },
  { agents: [agent('senior-dev', 'fixture', 'Fixture member', 'fixture-model')] });

it('S5 activated Settings describes the captured API generation and never publishes the raw fixture credential', async () => {
  await host.commands.get('unode.startAllAgents')!();
  await host.commands.get('unode.openSettings')!('providers');
  const panel = panels.find(p => p.viewType === 'unodeSettings')!;
  const updates = () => panel.posted.filter((m: any) => m.command === 'credentialDisplays') as any[];
  const row = () => updates().at(-1)?.providers.find((p: any) => p.providerId === 'openai')?.rows[0];
  await vi.waitFor(() => expect(row()?.active?.credential).toEqual({ kind: 'masked', label: 'fake••••-one' }));
  expect(row().nextStart).toEqual(row().active.credential);
  expect(row().agentName).toBe('Fixture member');
  const rendered: string[] = [];
  const slot = { dataset: { credentialDisplay: 'openai' }, replaceChildren: () => { rendered.length = 0; },
    appendChild: (line: { textContent: string }) => rendered.push(line.textContent) };
  const page = bootWebviewScript(panel.webview.html, { document: {
    querySelectorAll: selector => selector === '[data-credential-display]' ? [slot] : [],
  } });
  const deliver = () => { for (const listener of page.listeners.message ?? []) listener({ data: updates().at(-1) }); };
  deliver();
  expect(rendered).toEqual(['Fixture member · Active now: fake••••-one · Next message: fake••••-one']);
  const generation = row().active.generation;
  configured = second;
  secretChanged?.({ key: ref });
  await vi.waitFor(() => expect(row()?.nextStart).toEqual({ kind: 'masked', label: 'next••••-two' }));
  expect(row().active.credential).toEqual({ kind: 'masked', label: 'fake••••-one' });
  expect(row().active.generation).toBe(generation);
  deliver();
  expect(rendered).toEqual(['Fixture member · Active now: fake••••-one · Next message: next••••-two']);
  expect(page.savedStates).toEqual([]);
  configured = undefined;
  secretChanged?.({ key: ref });
  await vi.waitFor(() => expect(row()?.nextStart).toEqual({ kind: 'not-configured' }));
  expect(row().active.generation).toBe(generation);
  await host.commands.get('unode.stopAllAgents')!();
  await vi.waitFor(() => expect(row()?.active).toBeUndefined());
  deliver();
  expect(rendered).toEqual(['Fixture member · Next message: Not configured']);
  expect(requests).toHaveLength(0);
  const saved = [context.globalState, context.workspaceState].map(state => state.keys().map(key => [key, state.get(key)]));
  const observed = JSON.stringify([panel.webview.html, panels.flatMap(p => p.posted), saved, logs, host.warnings, host.infos, rendered, page.savedStates, page.postedMessages]);
  for (const key of [first, second]) expect(observed).not.toContain(key);
  SettingsPanel.current?.dispose();
});

it('Key removal keeps history and draft', async () => {
  const screen = chatScreen(chat, { readable: true });
  const page = screen.page();
  const input = page.elements.get('input')!;
  const send = page.elements.get('send')!;
  const requestCount = requests.length;
  const execute = vi.fn((name: string, ...args: unknown[]) => host.commands.get(name)?.(...args));
  const originalExecute = host.overrides['vscode.commands.executeCommand'];
  host.overrides['vscode.commands.executeCommand'] = execute;
  let finishStream!: () => void;
  const hold = new Promise<void>(resolve => { finishStream = resolve; });
  const originalStore = context.secrets.store;
  const originalInputBox = host.overrides['vscode.window.showInputBox'];
  context.secrets.store = async (key: string, value: string) => {
    expect(key).toBe(ref);
    configured = value;
    secretChanged({ key });
  };
  host.overrides['vscode.window.showInputBox'] = async () => second;
  try {
    configured = first;
    chat.refresh();
    scripts.set('fixture-model', () => ({ text: 'A completed reply.' }));
    await vi.waitFor(() => expect(send.disabled).toBe(false));
    await screen.send('First question');
    await vi.waitFor(() => expect(screen.transcript()).toContain('A completed reply.'));
    scripts.set('fixture-model', () => ({ text: 'Streaming reply begins and then it ends.', hold }));
    await screen.send('Second question');
    await vi.waitFor(() => expect(screen.transcript()).toContain('Streaming reply'));

    input.value = 'An unsent draft';
    page.dispatchElementEvent(input, 'input', {});
    configured = undefined;
    secretChanged({ key: ref });
    await vi.waitFor(() => expect(send.disabled).toBe(true));
    expect(screen.transcript()).toContain('A completed reply.');
    expect(screen.transcript()).toContain('Streaming reply');
    expect(input.disabled).toBe(false);
    expect(input.value).toBe('An unsent draft');
    chat.appendDelta('fixture', ' (Still streaming.) ');
    await vi.waitFor(() => expect(screen.transcript()).toContain('Still streaming.'));
    const priorSends = page.postedMessages.filter((m: any) => m.command === 'send').length;
    page.dispatchElementEvent(send, 'click');
    page.dispatchElementEvent(input, 'keydown', { key: 'Enter', preventDefault() {} });
    const status = page.elements.get('sendStatus')!;
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe('Add an API key to send this. Your draft is kept.');
    expect(input.value).toBe('An unsent draft');
    expect(page.postedMessages.filter((m: any) => m.command === 'send')).toHaveLength(priorSends);
    page.postedMessages.push({ command: 'send', agentId: 'fixture', text: 'Blocked draft', requestId: 'missing-key', mode: 'act' });
    await screen.pump();
    await vi.waitFor(() => expect(logs).toEqual(expect.arrayContaining([
      expect.stringMatching(/composer send rejected: clause=missing-credential;.*requestId=missing-key/),
    ])));
    expect(screen.transcript()).not.toContain('Blocked draft');
    expect(requests).toHaveLength(requestCount + 2);
    finishStream();
    await vi.waitFor(() => expect(screen.transcript()).toContain('and then it ends.'));
    expect(requests).toHaveLength(requestCount + 2);

    expect(page.elements.get('credentialRepairText')?.textContent).toBe('Add an API key to send messages with OpenAI.');
    const action = page.elements.get('credentialRepairAction')!;
    expect(action.title).toBe('Open OpenAI in UnodeAi Settings.');
    page.dispatchElementEvent(action, 'click');
    await screen.pump();
    expect(execute).toHaveBeenCalledWith('unode.openSettings', 'providers', 'openai');
    const panel = panels.filter(p => p.viewType === 'unodeSettings').at(-1)!;
    await vi.waitFor(() => expect(panel.webview.html).toContain('data-provider-section="provider:openai"'));
    await panel.receive?.({ command: 'providerAction', cardId: 'provider:openai', action: 'saveProviderKey', clickId: 'restore-key', revision: 1 });
    await vi.waitFor(() => expect(send.disabled).toBe(false));
    expect(input.value).toBe('An unsent draft');
    scripts.set('fixture-model', () => ({ text: 'Reply after saving.' }));
    await screen.send(String(input.value));
    await vi.waitFor(() => expect(screen.transcript()).toContain('Reply after saving.'));
    expect(requests).toHaveLength(requestCount + 3);
  } finally {
    finishStream();
    scripts.delete('fixture-model');
    context.secrets.store = originalStore;
    if (originalInputBox === undefined) delete host.overrides['vscode.window.showInputBox'];
    else host.overrides['vscode.window.showInputBox'] = originalInputBox;
    if (originalExecute === undefined) delete host.overrides['vscode.commands.executeCommand'];
    else host.overrides['vscode.commands.executeCommand'] = originalExecute;
    SettingsPanel.current?.dispose();
    configured = undefined;
  }
});

it('Member-only key is visible on provider card', async () => {
  const envKey = 'OPENAI_API_KEY';
  const memberKey = 'synthetic-short-fixture';
  vi.stubEnv(envKey, undefined);
  configured = undefined;
  const original = SessionManager.prototype.getAll;
  let manager: SessionManager | undefined;
  const getAll = vi.spyOn(SessionManager.prototype, 'getAll').mockImplementation(function (this: SessionManager) {
    manager = this;
    return original.call(this);
  });
  try {
    await host.commands.get('unode.openSettings')!('providers');
    const panel = panels.filter(p => p.viewType === 'unodeSettings').at(-1)!;
    const latest = () => panel.posted.filter((message: any) => message.command === 'credentialDisplays').at(-1) as any;
    const provider = () => latest()?.providers.find((p: any) => p.providerId === 'openai');
    const wait = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });
    await wait(() => expect(provider()?.keyStatus).toBe('Key: not set'));
    const member = manager!.get('fixture')!;
    const previous = member.config.env;
    try {
      member.config.env = { ...previous, [envKey]: memberKey };
      SettingsPanel.refreshProvidersCurrent();
      await wait(() => expect(provider()?.keyStatus).toBe('Set for Fixture member only.'));
      expect(JSON.stringify(provider())).not.toContain(memberKey);
      expect(JSON.stringify(provider())).not.toContain(envKey);
      const slot = { dataset: { providerKeyStatus: 'openai' }, textContent: '' };
      const page = bootWebviewScript(panel.webview.html, { document: {
        querySelectorAll: selector => selector === '[data-provider-key-status]' ? [slot] : [],
      } });
      for (const listener of page.listeners.message ?? []) listener({ data: latest() });
      expect(slot.textContent).toBe('Set for Fixture member only.');

      await host.commands.get('unode.startAllAgents')!();
      await wait(() => expect(provider()?.rows[0].active).toBeDefined());
      member.config.env = previous;
      SettingsPanel.refreshProvidersCurrent();
      await wait(() => expect(provider()?.keyStatus).toBe('Key: not set'));
      expect(provider().rows[0].active).toBeDefined();

      member.config.env = { ...previous, [envKey]: memberKey };
      vi.stubEnv(envKey, 'synthetic-provider-environment');
      SettingsPanel.refreshProvidersCurrent(true);
      await wait(() => expect(panel.posted.some((msg: any) =>
        msg.command === 'providerSections' && JSON.stringify(msg).includes('Key: from your environment'))).toBe(true));

      vi.stubEnv(envKey, undefined);
      configured = first;
      secretChanged({ key: ref });
      await wait(() => expect(panel.posted.some((msg: any) =>
        msg.command === 'providerSections' && JSON.stringify(msg).includes('provider-key-set'))).toBe(true));
    } finally {
      member.config.env = previous;
      await host.commands.get('unode.stopAllAgents')!();
    }
  } finally {
    getAll.mockRestore();
    vi.unstubAllEnvs();
    SettingsPanel.current?.dispose();
    configured = undefined;
  }
});

it('projects the actual activated billing reply without exposing the credential or making an extra request', async () => {
  unodeKey = 'invented-billing-fixture-key';
  const calls: string[] = [];
  const fallback = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    calls.push(input);
    if (input.endsWith('/api/usage/balance')) return new Response('{}', { status: 404 });
    if (!input.includes('/dashboard/billing/')) return fallback(input, init);
    expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${unodeKey}`);
    const response = new Response(JSON.stringify(input.endsWith('/subscription') ? { hard_limit_usd: 10 } : { total_usage: 0.6248 }));
    Object.defineProperties(response, {
      redirected: { value: true }, url: { value: 'https://answer.example.test:8443/private?fixture-query' },
    });
    return response;
  });
  try {
    await host.commands.get('unode.openSettings')!('account');
    const panel = panels.filter(p => p.viewType === 'unodeSettings').at(-1)!;
    await vi.waitFor(() => expect(panel.webview.html).toContain('data-account-state="api-key"'));
    expect(calls).toEqual([]);
    await panel.receive?.({ command: 'requestBalance', providerId: 'unode' });
    const reply = panel.posted.find((message: any) => message.command === 'balance');
    expect(reply).toEqual({ command: 'balance', providerId: 'unode', balance: {
      status: 'finite', quotaKind: 'key', remainingUsd: 9.993752, usedUsd: 0.006248, limitUsd: 10,
      observedAt: expect.any(Number), thresholdUsd: 5,
    } });
    expect(JSON.stringify(reply)).not.toContain(unodeKey);
    const notices = panel.posted.filter((message: any) => message.command === 'metadataRedirect');
    expect(notices).toEqual([{ command: 'metadataRedirect', connectionId: 'unode',
      text: 'Metadata request redirected: configured host www.unodetech.xyz; answering host answer.example.test:8443.' }]);
    const slot = { getAttribute: () => 'unode', textContent: '' };
    const page = bootWebviewScript(panel.webview.html, { document: {
      querySelectorAll: selector => selector === '[data-metadata-redirect]' ? [slot] : [],
    } });
    for (const listener of page.listeners.message ?? []) listener({ data: notices[0] });
    expect(slot.textContent).toBe((notices[0] as { text: string }).text);
    expect(calls).toEqual([
      'https://www.unodetech.xyz/api/usage/balance',
      'https://www.unodetech.xyz/v1/dashboard/billing/subscription',
      'https://www.unodetech.xyz/v1/dashboard/billing/usage',
    ]);
  } finally {
    vi.stubGlobal('fetch', fallback);
    SettingsPanel.current?.dispose();
    unodeKey = undefined;
  }
});

it('replaces the Providers quota line after saving a key and discards an older reply', async () => {
  unodeKey = first;
  const balanceRequests: string[] = [];
  const fetchBefore = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const key = new Headers(init?.headers).get('Authorization') ?? '';
    if (input.endsWith('/api/usage/balance')) {
      balanceRequests.push(key);
      return new Response('{}', { status: key === `Bearer ${first}` ? 401 : 404 });
    }
    if (input.endsWith('/subscription')) return Response.json({ hard_limit_usd: 10 });
    if (input.endsWith('/usage')) return Response.json({ total_usage: 0 });
    if (input.endsWith('/models')) return Response.json({ data: [] });
    return new Response('{}', { status: 404 });
  });
  host.overrides['vscode.window.showInputBox'] = async () => second;
  const originalStore = context.secrets.store;
  context.secrets.store = async (name: string, value: string) => {
    expect(name).toBe(unodeRef);
    unodeKey = value;
    secretChanged?.({ key: name });
  };
  const originalFetch = BalanceService.prototype.fetchBalanceDetailed;
  let holdOld = false;
  let oldWaiting = false;
  let releaseOld!: () => void;
  const oldReply = new Promise<void>(resolve => { releaseOld = resolve; });
  const fetchBalance = vi.spyOn(BalanceService.prototype, 'fetchBalanceDetailed').mockImplementation(async function (this: BalanceService, ...args) {
    const result = await originalFetch.apply(this, args);
    if (holdOld && args[1] === first) {
      oldWaiting = true;
      await oldReply;
    }
    return result;
  });
  try {
    await host.commands.get('unode.openSettings')!('providers');
    const panel = panels.filter(p => p.viewType === 'unodeSettings').at(-1)!;
    await vi.waitFor(() => expect(panel.webview.html).toContain('data-balance data-provider="unode"'));
    const slot = { dataset: { balanceVersion: '' }, hidden: true, textContent: '' };
    const versionOf = (html: string) => /data-balance data-provider="unode" data-balance-version="(\d+)"/.exec(html)?.[1];
    const replies = () => (panel.posted as any[]).filter(msg => msg.command === 'balance');
    const latestPatch = () => (panel.posted as any[]).findLast(msg => msg.command === 'providerSections');
    const patch = () => latestPatch()?.sections.find((section: { key: string }) => section.key === 'provider:unode')?.html ?? '';
    const page = bootWebviewScript(panel.webview.html, { document: {
      querySelector: selector => selector === '[data-balance][data-provider="unode"]' ? slot : undefined,
    } });
    const paint = (msg: unknown) => { for (const listener of page.listeners.message ?? []) listener({ data: msg }); };
    const request = (version?: string) => Promise.resolve(panel.receive?.({ command: 'requestBalance', providerId: 'unode',
      ...(version ? { version: Number(version) } : {}) }));
    const oldVersion = versionOf(panel.webview.html);
    slot.dataset.balanceVersion = oldVersion ?? '';
    await request(oldVersion);
    paint(replies().at(-1));
    expect(slot.textContent).toContain('rejected');
    holdOld = true;
    const late = request(oldVersion);
    await vi.waitFor(() => expect(oldWaiting).toBe(true));
    await panel.receive?.({ command: 'providerAction', cardId: 'provider:unode', action: 'saveProviderKey', clickId: 'balance-change', revision: 1 });
    await vi.waitFor(() => {
      expect(patch()).toContain('data-balance-version=');
      expect(versionOf(patch())).not.toBe(oldVersion);
    });
    const newVersion = versionOf(patch())!;
    slot.dataset.balanceVersion = newVersion;
    slot.hidden = true;
    slot.textContent = '';
    await request(newVersion);
    paint(replies().at(-1));
    expect(slot.textContent).toContain('$10.00');
    expect(slot.hidden).toBe(false);
    const beforeLate = replies().length;
    releaseOld();
    await late;
    expect(replies()).toHaveLength(beforeLate);
    expect(slot.textContent).toContain('$10.00');
    expect(balanceRequests).toEqual([`Bearer ${first}`, `Bearer ${second}`]);
    const previousPatch = latestPatch();
    secretChanged?.({ key: unodeRef });
    await vi.waitFor(() => expect(latestPatch()).not.toBe(previousPatch));
    expect(versionOf(patch())).toBe(newVersion);
  } finally {
    releaseOld();
    fetchBalance.mockRestore();
    context.secrets.store = originalStore;
    SettingsPanel.current?.dispose();
    vi.stubGlobal('fetch', fetchBefore);
    unodeKey = undefined;
  }
});
