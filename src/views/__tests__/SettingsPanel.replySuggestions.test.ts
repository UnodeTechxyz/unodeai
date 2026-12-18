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
    showInformationMessage: vi.fn().mockResolvedValue(undefined),
    showWarningMessage: vi.fn().mockResolvedValue(undefined),
    showErrorMessage: vi.fn().mockResolvedValue(undefined),
  },
}));

import { SettingsPanel } from '../SettingsPanel';
afterEach(() => {
  (SettingsPanel as any).current?.dispose();
  SettingsPanel.current = undefined;
  state.panel = undefined;
  state.onMessage = undefined;
});

it('shows the exact configured reply model and directs key repairs to the service card', async () => {
  const saveNewWorkDefault = vi.fn(async () => ({ kind: 'ok', text: 'Saved.' } as const));
  SettingsPanel.createOrShow({} as any, {
    bridge: { getSnapshot: async () => ({ providers: [], mcpServers: [] }) } as any,
    promptAndStoreSecret: async () => false, openTeamFile: () => {},
    getNewWorkDefaults: async () => ({ canUseUnode: false, rows: [{
      id: 'replies', label: 'Reply suggestions', selected: 'fixture-model', hint: 'Key problem on Unode - fix it above.',
      options: [{ value: 'off', label: 'Off' }, { value: 'fixture-model', label: 'Unode · exact-fixture/model' },
        { value: 'pick:unode', label: 'Enter a model ID on Unode…' }],
    }] }), saveNewWorkDefault,
  });
  await vi.waitFor(() => expect(state.panel.webview.html).toContain('Unode · exact-fixture/model'));
  expect(state.panel.webview.html).toContain('Key problem on Unode - fix it above.');
  expect(state.panel.webview.html).not.toContain('data-command="setReplySuggestionKey"');
  for (const value of ['pick:unode', 'off']) {
    await state.onMessage?.({ command: 'providerAction', action: 'saveNewWorkDefault', cardId: 'default:replies', revision: 1, value, clickId: value.replace(':', '-') });
    expect(saveNewWorkDefault).toHaveBeenLastCalledWith('replies', value);
  }
});
