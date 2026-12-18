import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  panel: undefined as any,
  onMessage: undefined as ((message: unknown) => Promise<void>) | undefined,
  executed: [] as unknown[][],
}));

vi.mock('vscode', () => ({
  ViewColumn: { One: 1 },
  commands: {
    executeCommand: vi.fn(async (...args: unknown[]) => { state.executed.push(args); }),
  },
  window: {
    createWebviewPanel: vi.fn(() => {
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
        onDidDispose: () => ({ dispose: () => {} }),
        dispose: () => {},
        reveal: vi.fn(),
      };
      state.panel = panel;
      return panel;
    }),
    showInformationMessage: vi.fn().mockResolvedValue(undefined),
  },
}));

import { SettingsPanel } from '../SettingsPanel';

function show() {
  SettingsPanel.createOrShow({} as any, {
    bridge: {
      getSnapshot: async () => ({
        providers: [
          { providerId: 'roam', name: 'Roam', apiKeySecretName: 'ROAM_API_KEY', hasApiKey: true, authKind: 'api-key', presentation: { runtimeLabel: 'OpenAI-compatible', billingLabel: 'Your Roam connection', privacySummary: 'Prompt data goes to Roam.', setup: { kind: 'api-key', actionLabel: 'Set API key' } } },
        ],
        mcpServers: [],
      }),
    } as any,
    promptAndStoreSecret: async () => false,
    openTeamFile: () => {},
    getDefaultProvider: () => 'roam',
  } as any);
}

afterEach(() => {
  (SettingsPanel as any).current?.dispose();
  SettingsPanel.current = undefined;
  state.panel = undefined;
  state.onMessage = undefined;
  state.executed = [];
});

describe('Providers navigation', () => {
  it('opens the existing Setup Guide from a Providers link and leaves the Workbench entry off this page', async () => {
    show();
    await vi.waitFor(() => expect(state.panel.webview.html).toMatch(/data-command="openSetupGuide"[^>]*>Setup guide<\/a>/));
    expect(state.panel.webview.html).not.toContain('Start a task');
    await state.onMessage!({ command: 'providerAction', action: 'openSetupGuide', cardId: 'header', clickId: 'guide', revision: 0 });
    expect(state.executed).toEqual([['unode.setupGuide']]);
    expect(state.panel.webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      command: 'providerActionResult', clickId: 'guide', text: 'Opened Setup Guide.',
    }));
  });
});
