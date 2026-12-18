import { expect, it, vi } from 'vitest';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.mock('../host/postWriteDiagnosticsSettle', () => ({ POST_WRITE_DIAGNOSTICS_SETTLE_MS: 0 }));
import { agent, context, installActivatedExtension, requests } from './support/activatedHarness';
import { recordPanels } from './support/setupGuidePage';
import { secretStorageKey } from '../secrets/secretStorageKey';
import { SettingsPanel } from '../views/SettingsPanel';
import { bootWebviewScript } from '../views/__tests__/support/webviewBoot';

vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });
const first = 'fake-' + 'invented-active'.repeat(5) + '-one';
const second = 'next-' + 'invented-replacement'.repeat(5) + '-two';
const ref = secretStorageKey('OPENAI_API_KEY');
let configured: string | undefined = first;
const unodeRef = secretStorageKey('UNODE_API_KEY');
let unodeKey: string | undefined;
await context.globalState.update('unode.metadataConsentHosts', [{ host: 'www.unodetech.xyz' }]);
let secretChanged: ((event: { key: string }) => void) | undefined;
Object.assign(context.secrets, {
  get: async (key: string) => key === ref ? configured : key === unodeRef ? unodeKey : undefined,
  onDidChange: (listener: (event: { key: string }) => void) => { secretChanged = listener; return { dispose() {} }; },
});
const logs: string[] = [];
const log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
host.overrides['vscode.window.createOutputChannel'] = () => ({ append: log, appendLine: log, trace: log, debug: log, info: log, warn: log, error: log,
  show() {}, hide() {}, clear() {}, dispose() {} });
const panels = recordPanels(host);
installActivatedExtension(host, () => {}, { agents: [agent('senior-dev', 'fixture', 'Fixture member', 'fixture-model')] });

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
  expect(rendered).toEqual(['Fixture member · Active now: fake••••-one · Next start: fake••••-one']);
  const generation = row().active.generation;
  configured = second;
  secretChanged?.({ key: ref });
  await vi.waitFor(() => expect(row()?.nextStart).toEqual({ kind: 'masked', label: 'next••••-two' }));
  expect(row().active.credential).toEqual({ kind: 'masked', label: 'fake••••-one' });
  expect(row().active.generation).toBe(generation);
  deliver();
  expect(rendered).toEqual(['Fixture member · Active now: fake••••-one · Next start: next••••-two']);
  expect(page.savedStates).toEqual([]);
  configured = undefined;
  secretChanged?.({ key: ref });
  await vi.waitFor(() => expect(row()?.nextStart).toEqual({ kind: 'not-configured' }));
  expect(row().active.generation).toBe(generation);
  await host.commands.get('unode.stopAllAgents')!();
  await vi.waitFor(() => expect(row()?.active).toBeUndefined());
  deliver();
  expect(rendered).toEqual(['Fixture member · Next start: Not configured']);
  expect(requests).toHaveLength(0);
  const saved = [context.globalState, context.workspaceState].map(state => state.keys().map(key => [key, state.get(key)]));
  const observed = JSON.stringify([panel.webview.html, panels.flatMap(p => p.posted), saved, logs, host.warnings, host.infos, rendered, page.savedStates, page.postedMessages]);
  for (const key of [first, second]) expect(observed).not.toContain(key);
  SettingsPanel.current?.dispose();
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
