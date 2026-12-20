import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ html: '', onMessage: undefined as ((msg: unknown) => Promise<void>) | undefined }));
vi.mock('vscode', () => ({
  ViewColumn: { One: 1 },
  window: {
    createWebviewPanel: () => ({
      webview: {
        cspSource: 'fixture:',
        get html() { return state.html; },
        set html(value: string) { state.html = value; },
        postMessage: vi.fn(),
        onDidReceiveMessage: (fn: typeof state.onMessage) => { state.onMessage = fn; return { dispose() {} }; },
      },
      onDidDispose: () => ({ dispose() {} }),
      dispose() {},
      reveal() {},
    }),
    showErrorMessage: vi.fn(),
  },
}));
import { SettingsPanel } from '../SettingsPanel';
import { EffectiveConnectionRegistry } from '../../routes/ConnectionRegistry';

afterEach(() => {
  (SettingsPanel.current as unknown as { dispose(): void } | undefined)?.dispose();
  SettingsPanel.current = undefined;
  state.html = '';
  state.onMessage = undefined;
});


describe('Unode defaults offer', () => {
  it.each([true, false])('uses the host test proof to offer the helper (%s)', async canUseUnode => {
    const useUnodeDefaults = vi.fn(async () => ({ kind: 'ok', text: 'Saved.' } as const));
    const registry = new EffectiveConnectionRegistry();
    const unode = registry.profiles.find(profile => profile.id === 'unode')!;
    SettingsPanel.createOrShow({} as any, {
      bridge: { getSnapshot: async () => ({ providers: [{ providerId: 'unode', name: 'Unode', hasApiKey: true,
        authKind: unode.authKind, presentation: unode.presentation }], mcpServers: [] }) } as any,
      promptAndStoreSecret: async () => false, openTeamFile: () => {}, useUnodeDefaults,
      getNewWorkDefaults: async () => ({ canUseUnode, rows: [] }),
    });
    await vi.waitFor(() => expect(state.html).toContain('Key: <span class="provider-key-set">set</span>'));
    expect(state.html.includes('Use Unode where nothing is chosen')).toBe(canUseUnode);
    expect(state.html).toContain('<h3 title="Services you use with your own key.">Model services (API key)</h3>');
    expect(state.html.includes('title="Fills unset agent/media choices."')).toBe(canUseUnode);
    await state.onMessage?.({ command: 'providerAction', action: 'useUnodeDefaults', cardId: 'provider:unode', revision: 1, clickId: 'forged' });
    expect(useUnodeDefaults).not.toHaveBeenCalled();
    await state.onMessage?.({ command: 'providerAction', action: 'useUnodeDefaults', cardId: 'defaults-unode', revision: 1, clickId: 'helper' });
    expect(useUnodeDefaults).toHaveBeenCalledTimes(canUseUnode ? 1 : 0);
  });
});
