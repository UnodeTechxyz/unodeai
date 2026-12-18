import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  panel: undefined as any,
  onMessage: undefined as ((message: unknown) => Promise<void>) | undefined,
  onDispose: undefined as (() => void) | undefined,
  openExternal: vi.fn(async () => true),
}));

vi.mock('vscode', () => ({
  ViewColumn: { One: 1 },
  Uri: { parse: (value: string) => ({ value }) },
  env: { openExternal: state.openExternal },
  window: {
    createWebviewPanel: vi.fn(() => {
      let disposed = false;
      const webview = {
        cspSource: 'vscode-webview:',
        html: '',
        onDidReceiveMessage: (callback: (message: unknown) => Promise<void>) => {
          state.onMessage = callback;
          return { dispose: () => {} };
        },
        postMessage: vi.fn(),
      };
      const panel = {
        webview,
        onDidDispose: (callback: () => void) => {
          state.onDispose = callback;
          return { dispose: () => {} };
        },
        dispose: () => {
          if (disposed) { return; }
          disposed = true;
          state.onDispose?.();
        },
        reveal: vi.fn(),
      };
      state.panel = panel;
      return panel;
    }),
    showInformationMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
  },
}));

import { SettingsPanel, type BalanceView } from '../SettingsPanel';
import { BalanceService } from '../../models/BalanceService';
import { runInNewContext } from 'node:vm';

function provider(hasApiKey: boolean) {
  return {
    providerId: 'unode',
    connectionId: 'unode',
    name: 'Unode',
    apiKeySecretName: 'UNODE_API_KEY',
    canManageApiKey: true,
    hasApiKey,
    authKind: 'api-key',
    catalogKind: 'openai-models',
    presentation: {
      runtimeLabel: 'OpenAI-compatible',
      billingLabel: 'Your Unode connection',
      privacySummary: 'Prompt data goes to Unode.',
      signupUrl: 'https://www.unodetech.xyz/login',
      pricingUrl: 'https://www.unodetech.xyz/pricing',
      balanceAvailable: true,
      setup: { kind: 'api-key', actionLabel: 'Set API key' },
    },
  };
}

function show(hasApiKey: boolean, getProviderBalance = vi.fn(async (): Promise<BalanceView | undefined> => undefined), custom = false,
  extra: Record<string, unknown> = {}) {
  const providers = [provider(hasApiKey)];
  if (custom) providers.push({ ...provider(true), providerId: 'custom:fixture', connectionId: 'custom:fixture', name: 'Fixture gateway' });
  SettingsPanel.createOrShow({} as any, {
    bridge: {
      getSnapshot: async () => ({ providers, mcpServers: [] }),
    } as any,
    promptAndStoreSecret: vi.fn(async () => true),
    openTeamFile: () => {},
    getProviderBalance,
    ...extra,
  }, 'account');
  return getProviderBalance;
}

afterEach(() => {
  (SettingsPanel as any).current?.dispose();
  SettingsPanel.current = undefined;
  state.panel = undefined;
  state.onMessage = undefined;
  state.onDispose = undefined;
  state.openExternal.mockClear();
});

describe('SettingsPanel Unode Account hub', () => {
  it('shows the no-key state without inventing a signed-in account', async () => {
    const getProviderBalance = show(false);
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('data-account-state="no-key"'));

    const body = state.panel.webview.html.slice(state.panel.webview.html.lastIndexOf('</style>'));
    expect(body).toContain('No Unode API key configured');
    expect(body).toContain('Connect an API key');
    expect(body).toContain('Create account / sign in');
    expect(body).not.toContain('Connected with an API key.');
    expect(getProviderBalance).not.toHaveBeenCalled();
  });

  it('keeps a configured key distinct from sign-in and reports balance states only after an explicit request', async () => {
    const getProviderBalance = show(true, vi.fn(async (): Promise<BalanceView> => ({ status: 'finite', quotaKind: 'key', remainingUsd: 1.25, limitUsd: 10, usedUsd: 8.75, observedAt: 1000, thresholdUsd: 5 })));
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('data-account-state="api-key"'));

    const body = state.panel.webview.html.slice(state.panel.webview.html.lastIndexOf('</style>'));
    expect(body).toContain('Connected with an API key.');
    expect(body).toContain('Check balance');
    expect(body).toContain('Quota unavailable - no approved metadata response was available from Unode.');
    expect(body).toContain("Low key quota");
    expect(getProviderBalance).not.toHaveBeenCalled();

    await state.onMessage?.({ command: 'requestBalance', providerId: 'unode' });
    expect(getProviderBalance).toHaveBeenCalledWith('unode');
    expect(state.panel.webview.postMessage).toHaveBeenCalledWith({
      command: 'balance',
      providerId: 'unode',
      balance: { status: 'finite', quotaKind: 'key', remainingUsd: 1.25, limitUsd: 10, usedUsd: 8.75, observedAt: 1000, thresholdUsd: 5 },
    });

    await state.onMessage?.({ command: 'requestBalance', providerId: 'custom:attacker' });
    expect(getProviderBalance).toHaveBeenCalledTimes(1);
  });

  describe.each([
    ['https://www.unodetech.xyz/v1', 'Key quota', 'Low key quota'],
    ['https://custom.example/v1', 'Remaining quota', 'Low remaining quota'],
  ])('billing projection for %s', (base, label, warning) => {
    const scenarios = [
      { hard: 10, cents: 0.6248, threshold: 5, expected: label + ': $9.99' },
      { hard: 10, cents: 990, threshold: 5, expected: label + ': $0.10', low: true },
      { hard: 10, cents: 990, threshold: 0, expected: label + ': $0.10' },
      { hard: 10, cents: 500, threshold: 5, expected: label + ': $5.00' },
      { hard: 10, cents: 500.1, threshold: 5, expected: label + ': $5.00', low: true },
      { hard: 10, cents: 1600, threshold: 5, expected: label + ': $0.00', low: true },
      { hard: 100000000, cents: 246197.1024, threshold: 5, expected: label + ': Unlimited' },
      { hard: 1000000, cents: 0, threshold: 5, expected: label + ': Unlimited' },
      { hard: 5000000, cents: 0, threshold: 5, expected: label + ': Unlimited' },
      { hard: 10, cents: undefined, threshold: 5, expected: label + ' unavailable' },
      { hard: 10, cents: 'Infinity', threshold: 5, expected: label + ' unavailable' },
      { hard: 10, cents: 990, threshold: 5, rejected: true, expected: 'Key invalid, expired or exhausted - check your key' },
      { hard: 10, cents: 990, threshold: 5, stale: true, expected: label + ' unavailable · Last-known: $0.10 (observed 1970-01-01T00:00:01.000Z)' },
    ];
    it.each(scenarios)('renders $expected (threshold $threshold)', async scenario => {
      let now = 1000;
      let failed = false;
      const fetchFn = vi.fn(async (url: string) => {
        if (url.endsWith('/api/usage/balance')) return { status: 404, ok: false, text: async () => '{}' };
        const usage = url.endsWith('/usage');
        const rejected = usage && scenario.rejected;
        const status = rejected ? 401 : failed ? 500 : 200;
        return { status, ok: status === 200, text: async () => JSON.stringify(
          usage ? { total_usage: scenario.cents } : { hard_limit_usd: scenario.hard },
        ) };
      });
      const svc = new BalanceService(fetchFn, { now: () => now, ttlMs: 1000 });
      const getProviderBalance = vi.fn(async (): Promise<BalanceView | undefined> => {
        const info = await svc.fetchBalance(base, 'synthetic-secret', { scope: label === 'Key quota' ? 'unode' : undefined });
        return info && { ...info, thresholdUsd: scenario.threshold };
      });
      if (scenario.stale) {
        await getProviderBalance();
        now += 1000;
        failed = true;
      }
      const custom = label === 'Remaining quota';
      const providerId = custom ? 'custom:fixture' : 'unode';
      show(true, getProviderBalance, custom);
      await vi.waitFor(() => expect(state.panel.webview.html).toContain('data-account-state="api-key"'));
      await state.onMessage?.({ command: 'requestBalance', providerId });
      const reply = state.panel.webview.postMessage.mock.calls.at(-1)[0];
      expect(reply.command).toBe('balance');
      expect(reply.providerId).toBe(providerId);
      expect(JSON.stringify(reply)).not.toContain('synthetic-secret');
      expect(fetchFn).toHaveBeenCalledTimes(scenario.stale ? 6 : 3);

      // Execute the actual webview renderers with synthetic DOM slots, not duplicated formatting logic.
      const html = state.panel.webview.html;
      const start = html.indexOf('    const formatBalanceInstant');
      const script = html.slice(start, html.indexOf("    window.addEventListener('message'", start));
      const card = { hidden: true, className: '', textContent: '' };
      const account = { hidden: false, className: '', textContent: '' };
      const sandbox = {
        balance: reply.balance, providerId,
        document: { querySelector: (selector: string) => selector === '[data-account-balance]' ? account : card },
      };
      runInNewContext(script + '\nrenderBalance(providerId, balance);', sandbox);
      const low = scenario.low === true;
      const text = scenario.expected + (low ? ' · ' + warning : '')
        + (label === 'Key quota' ? ' · Account balance not available here; API use also requires account funds.' : '');
      expect(card).toEqual({ hidden: false, className: low ? 'balance low' : 'balance', textContent: text });
      if (custom) {
        expect(account.textContent).toBe(''); // a custom card must not overwrite the Unode Account pane
        // Also cover a noncanonical endpoint's projection if it is used by the Unode connection.
        runInNewContext('renderAccountBalance("unode", balance);', sandbox);
      }
      expect(account).toEqual(card);
    });
  });
  it.each([{ expired: false, temporary: false, low: true }, { expired: true, temporary: false, low: false }, { expired: false, temporary: true, low: false }])('renders both account+key slots and suppresses stale/expired low warnings ($expired/$temporary)', async ({ expired, temporary, low }) => {
    const observation = { status: 'account' as const, accountUsd: 12.5, keyRemainingUsd: 2, usableUsd: 2, expiresAt: expired ? 1000 : 0, expired, observedAt: 1000 };
    const balance = { quotaKind: 'key' as const, thresholdUsd: 5, ...(temporary ? { status: 'unavailable' as const, temporary: true, lastKnown: observation } : observation) };
    show(true, async () => balance);
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('data-account-state="api-key"'));
    const html = state.panel.webview.html, start = html.indexOf('    const formatBalanceInstant');
    const script = html.slice(start, html.indexOf("    window.addEventListener('message'", start));
    const card = { hidden: true, className: '', textContent: '' }, account = { hidden: true, className: '', textContent: '' };
    runInNewContext(script + '\nrenderBalance("unode", balance);', { balance, document: { querySelector: (selector: string) => selector === '[data-account-balance]' ? account : card } });
    expect(card).toEqual(account); expect(card.textContent).toContain('Account balance: $12.50 · Key remaining: $2.00 · Usable balance: $2.00');
    expect(card.textContent.includes('Low usable balance')).toBe(low);
    expect(card.className).toBe(low ? 'balance low' : 'balance');
    if (temporary) expect(card.textContent).toContain('Balance temporarily unavailable. Try again later.');
    if (expired) expect(card.textContent).toContain('Key expired:');
    else expect(card.textContent).toContain('Key expires: Never');
  });
  it.each([
    [401, 'The gateway rejected the key: it may be invalid, expired or used up.'],
    [403, 'The gateway denied access without saying why.'],
  ] as const)('renders modern HTTP %s rejection guidance in both balance slots', async (status, guidance) => {
    const fetch = vi.fn(async () => Response.json({ error: { code: '' } }, { status }));
    const svc = new BalanceService(fetch);
    show(true, async () => {
      const info = await svc.fetchBalance('https://fixture.invalid/v1', 'fixture-key', { scope: 'unode' });
      return info && { ...info, thresholdUsd: 5 };
    });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('data-account-state="api-key"'));
    await state.onMessage?.({ command: 'requestBalance', providerId: 'unode' });
    const reply = state.panel.webview.postMessage.mock.calls.at(-1)[0];
    expect(reply.balance).toMatchObject({ status: 'rejected', guidance: expect.stringContaining(guidance) });
    const html = state.panel.webview.html, start = html.indexOf('    const formatBalanceInstant');
    const script = html.slice(start, html.indexOf("    window.addEventListener('message'", start));
    const card = { hidden: true, className: '', textContent: '' }, account = { hidden: true, className: '', textContent: '' };
    runInNewContext(script + '\nrenderBalance("unode", balance);', { balance: reply.balance, document: { querySelector: (selector: string) => selector === '[data-account-balance]' ? account : card } });
    expect(card).toEqual({ hidden: false, className: 'balance', textContent: reply.balance.guidance });
    expect(account).toEqual(card);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('opens only the host-owned current Unode links, never a webview-supplied destination', async () => {
    show(true);
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('data-account-state="api-key"'));

    await state.onMessage?.({ command: 'openSignup', linkKey: 'unode' });
    await state.onMessage?.({ command: 'openPricing', linkKey: 'unode' });
    await state.onMessage?.({ command: 'openSignup', linkKey: 'https://attacker.example/account' });
    await state.onMessage?.({ command: 'openUnodeKeys', linkKey: 'https://attacker.example/account' });

    expect(state.openExternal).toHaveBeenCalledTimes(3);
    expect(state.openExternal).toHaveBeenNthCalledWith(1, { value: 'https://www.unodetech.xyz/login' });
    expect(state.openExternal).toHaveBeenNthCalledWith(2, { value: 'https://www.unodetech.xyz/pricing' });
    expect(state.openExternal).toHaveBeenNthCalledWith(3, { value: 'https://www.unodetech.xyz/console/token' });
  });

  it('v0.9.115 A1a: without a key, Account and the Unode card offer Get a Unode key, run by the host only', async () => {
    const getUnodeKey = vi.fn(async () => 'cancelled');
    const getProviderKey = vi.fn(async () => ({ kind: 'cancelled', text: 'Cancelled.' } as const));
    show(false, undefined, false, { getUnodeKey, getProviderKey });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('data-account-state="no-key"'));
    const body = state.panel.webview.html.slice(state.panel.webview.html.lastIndexOf('</style>'));
    // Account pane: the guided steps first; pasting a key you already have stays available.
    expect(body).toContain('<button class="btn primary" data-command="getUnodeKey">Get a Unode key</button><button class="btn" data-command="setKey" data-secret-name="UNODE_API_KEY">Connect an API key</button>');
    expect(body).toContain('API use needs account funds.');
    expect(body.match(/data-command="getUnodeKey"/g)).toHaveLength(1);
    expect(body).toMatch(/data-command="getProviderKey"[^>]*>Get key<\/button>/);

    // The webview names no URL or secret; extra fields are ignored.
    await state.onMessage?.({ command: 'getUnodeKey', url: 'https://attacker.example/', secretName: 'OTHER_KEY' });
    expect(getUnodeKey).toHaveBeenCalledTimes(1);
    expect(getUnodeKey).toHaveBeenCalledWith();
    expect(state.openExternal).not.toHaveBeenCalled();
  });

  it('v0.9.115 A1a: no Get a Unode key action once a key is configured, or when the host offers none', async () => {
    show(true, undefined, false, { getUnodeKey: vi.fn() });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('data-account-state="api-key"'));
    expect(state.panel.webview.html).not.toContain('data-command="getUnodeKey"');
    (SettingsPanel as any).current?.dispose();
    SettingsPanel.current = undefined;

    show(false);
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('data-account-state="no-key"'));
    const body = state.panel.webview.html.slice(state.panel.webview.html.lastIndexOf('</style>'));
    expect(body).not.toContain('data-command="getUnodeKey"');
    expect(body).toContain('<button class="btn primary" data-command="setKey" data-secret-name="UNODE_API_KEY">Connect an API key</button>');
    await state.onMessage?.({ command: 'getUnodeKey' }); // no host action: nothing happens
    expect(state.openExternal).not.toHaveBeenCalled();
  });
});
