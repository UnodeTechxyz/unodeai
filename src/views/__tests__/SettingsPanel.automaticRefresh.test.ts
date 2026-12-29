import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  panel: undefined as any,
  onMessage: undefined as ((message: unknown) => Promise<void>) | undefined,
  onDispose: undefined as (() => void) | undefined,
}));

vi.mock('vscode', () => ({
  ViewColumn: { One: 1 },
  window: {
    createWebviewPanel: vi.fn(() => {
      let disposed = false;
      const webview = {
        cspSource: 'vscode-webview:', html: '', postMessage: vi.fn(),
        onDidReceiveMessage: (callback: (message: unknown) => Promise<void>) => {
          state.onMessage = callback;
          return { dispose: () => {} };
        },
      };
      const panel = {
        webview,
        onDidDispose: (callback: () => void) => {
          state.onDispose = callback;
          return { dispose: () => {} };
        },
        dispose: vi.fn(() => {
          if (disposed) return;
          disposed = true;
          state.onDispose?.();
        }),
        reveal: vi.fn(),
      };
      state.panel = panel;
      return panel;
    }),
    showInformationMessage: vi.fn().mockResolvedValue(undefined),
    showWarningMessage: vi.fn().mockResolvedValue(undefined),
    showErrorMessage: vi.fn().mockResolvedValue(undefined),
  },
}));

import { SettingsPanel } from '../SettingsPanel';
import { bootWebviewScript } from './support/webviewBoot';

const provider = (providerId: string) => ({
  providerId,
  connectionId: providerId,
  revision: 1,
  name: providerId,
  hasApiKey: false,
  canManageApiKey: true,
  apiKeySecretName: `${providerId.toUpperCase()}_API_KEY`,
  authKind: 'api-key',
  catalogKind: 'openai-models',
  billingKind: 'gateway-balance',
  baseUrl: `https://${providerId}.example/v1`,
  presentation: {
    runtimeLabel: 'OpenAI-compatible', billingLabel: 'Gateway', privacySummary: 'Prompts go here.',
    setup: { kind: 'api-key', actionLabel: 'Set API key' },
  },
});

afterEach(() => {
  (SettingsPanel as any).current?.dispose();
  SettingsPanel.current = undefined;
  state.panel = undefined;
  state.onMessage = undefined;
  state.onDispose = undefined;
});

describe('Settings automatic refresh controls', () => {
  it.each([true, false])('shows the estimate next to the flagged Unode date only (%s)', async estimatedLongContextCache => {
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers: [], mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false,
      openTeamFile: () => {},
      getSpendSettings: () => ({ targets: { agents: {} }, agents: [], catalogs: [
        { provider: 'unode', capturedAt: '2026-12-22T00:00:00Z', stale: true, models: 1, estimatedLongContextCache },
        { provider: 'roam', capturedAt: '2026-12-21T00:00:00Z', stale: false, models: 1 },
      ], repository: { state: 'none' }, diagnostics: [], suggestedTimeZone: 'UTC', referenceMode: 'roam',
      priceSources: [], dollarCoverage: [] }),
    });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Roam reference: 1 models'));
    const html = state.panel.webview.html;
    expect(html).toMatch(/value="unode"> <strong>Use Unode prices<\/strong>/);
    expect(html).toMatch(/value="roam" checked> <strong>Use Roam prices<\/strong>/);
    expect(html).toMatch(/value="token-only"> <strong>Count tokens only<\/strong>/);
    expect(html).toContain(`Unode reference: 1 models, captured 2026-12-22${estimatedLongContextCache ? '*' : ''} —`);
    expect(html).toContain('Roam reference: 1 models, captured 2026-12-21</li>');
    if (estimatedLongContextCache) expect(html).toMatch(/<\/ul>\s*<p class="meta">\* For very long input/);
    else expect(html).not.toContain('For very long input');
  });

  it('shows only scheduled providers plus a separate global-source toggle', async () => {
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers: [provider('roam'), provider('openai')], mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false,
      openTeamFile: () => {},
      getProviderAutomaticRefresh: (id) => id === 'roam' ? true : id === 'unode' ? false : undefined,
      getSpendSettings: () => ({ targets: { agents: {} }, agents: [], catalogs: [], repository: { state: 'none' },
        diagnostics: [], suggestedTimeZone: 'UTC', referenceMode: 'unselected', priceSources: [], dollarCoverage: [] }),
      getGlobalPricingSourcesAutomaticRefresh: () => false,
    });
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('Automatic daily price refresh'));
    const html = state.panel.webview.html;
    const providers = html.slice(html.indexOf('id="providers"'), html.indexOf('id="spend"'));
    const spend = html.slice(html.indexOf('id="spend"'), html.indexOf('</script>'));
    expect(providers).not.toContain('data-provider-automatic-refresh');
    expect(spend).toContain('data-provider-id="roam" checked');
    expect(spend).toContain('title="Your time zone, e.g. America/Vancouver."');
    expect(spend).toContain('title="Per-agent share for spend reminders."');
    expect(spend).toContain('title="Used only when the real price is unknown."');
    expect(spend).toContain('Unode automatic daily price refresh');
    expect(spend).toContain('Roam automatic daily price refresh');
    expect(state.panel.webview.html).not.toContain('data-provider-automatic-refresh data-provider-id="openai"');
    expect(state.panel.webview.html).toContain('data-setting="globalPricingSourcesAutomaticRefresh"');
    expect(state.panel.webview.html).not.toContain('data-setting="globalPricingSourcesAutomaticRefresh" checked');
  });

  it('accepts only rendered provider ids and boolean values', async () => {
    const setProvider = vi.fn(async () => {});
    const setGlobal = vi.fn(async () => {});
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers: [provider('roam')], mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false,
      openTeamFile: () => {},
      getProviderAutomaticRefresh: (id) => id === 'roam' ? true : undefined,
      setProviderAutomaticRefresh: setProvider,
      getGlobalPricingSourcesAutomaticRefresh: () => true,
      setGlobalPricingSourcesAutomaticRefresh: setGlobal,
    });
    await vi.waitFor(() => expect(state.onMessage).toBeDefined());
    await vi.waitFor(() => expect(state.panel.webview.html).toContain('id="spend"'));
    const ref = { dataset: { providerId: 'roam' }, checked: false };
    const page = bootWebviewScript(state.panel.webview.html);
    for (const listener of page.listeners.change) {
      listener({ target: { matches: () => false, closest: (selector: string) =>
        selector === '[data-provider-automatic-refresh]' ? ref : null } });
    }
    const toggle = page.postedMessages.at(-1);
    expect(toggle).toEqual({ command: 'setProviderAutomaticRefresh', providerId: 'roam', value: false });
    await state.onMessage!(toggle);
    await state.onMessage!({ command: 'setProviderAutomaticRefresh', providerId: 'forged', value: true });
    await state.onMessage!({ command: 'setProviderAutomaticRefresh', providerId: 'roam', value: 'false' });
    await state.onMessage!({ command: 'setGlobalPricingSourcesAutomaticRefresh', value: false });
    await state.onMessage!({ command: 'setGlobalPricingSourcesAutomaticRefresh', value: 'false' });
    expect(setProvider).toHaveBeenCalledOnce();
    expect(setProvider).toHaveBeenCalledWith('roam', false);
    expect(setGlobal).toHaveBeenCalledOnce();
    expect(setGlobal).toHaveBeenCalledWith(false);
  });
});
