import { afterEach, expect, it, vi } from 'vitest';
import type { VoiceDictation } from '../../settings/AuthoritySettings';
import { osDictationHint } from '../../media/voice/platform/OsDictationPlatform';
import type { OfficeRendererPreference } from '../../office/OfficeRendererSelection';

const state = vi.hoisted(() => ({ panel: undefined as any, receive: undefined as undefined | ((msg: unknown) => Promise<void>) }));
vi.mock('vscode', () => ({
  ViewColumn: { One: 1 },
  window: {
    createWebviewPanel: () => (state.panel = {
      webview: { html: '', cspSource: 'fixture:', postMessage: vi.fn(), onDidReceiveMessage: (fn: typeof state.receive) => { state.receive = fn; return { dispose() {} }; } },
      onDidDispose: () => ({ dispose() {} }), reveal: vi.fn(), dispose: vi.fn(),
    }),
    showErrorMessage: vi.fn(),
  },
}));
import { SettingsPanel } from '../SettingsPanel';

afterEach(() => { (SettingsPanel as any).current?.dispose(); SettingsPanel.current = undefined; });

function expectChoiceButtons(command: string, choiceAttribute: string, labels: Record<string, string>, selected?: string) {
  const html: string = state.panel.webview.html;
  const buttons = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)]
    .filter(([, attributes]) => attributes.includes(`data-command="${command}"`));
  expect(buttons.map(([, attributes, content]) => ({
    value: attributes.match(new RegExp(`${choiceAttribute}="([^"]+)"`))?.[1],
    pressed: attributes.match(/aria-pressed="([^"]+)"/)?.[1],
    content,
  }))).toEqual(Object.entries(labels).map(([value, label]) => ({
    value,
    pressed: String(value === selected),
    content: value === selected ? `<span aria-hidden="true">✓ </span>${label}` : label,
  })));
}

it('marks the default renderer and moves the mark when the renderer preference changes', async () => {
  const labels = {
    automatic: 'Automatic',
    'word-powerpoint': 'Prefer Word/PowerPoint',
    libreoffice: 'Prefer LibreOffice (Word/PowerPoint when LibreOffice is not available)',
  };
  let preference: OfficeRendererPreference = 'automatic';
  SettingsPanel.createOrShow({} as any, {
    bridge: { getSnapshot: async () => ({ providers: [], mcpServers: [] }) } as any,
    promptAndStoreSecret: async () => false, openTeamFile: () => {},
    refreshLocalApplications: async () => {}, wordPowerPointRendering: true,
    getOfficeRendererPreference: () => preference,
    setOfficeRendererPreference: async choice => { preference = choice; },
  }, 'more');

  await vi.waitFor(() => expectChoiceButtons('setOfficeRendererPreference', 'data-renderer-preference', labels, 'automatic'));
  for (const rendererPreference of ['word-powerpoint', 'libreoffice', 'automatic'] as const) {
    await state.receive!({ command: 'setOfficeRendererPreference', rendererPreference });
    expectChoiceButtons('setOfficeRendererPreference', 'data-renderer-preference', labels, rendererPreference);
  }
});

it('scopes the selected choice styles and hover colors to pressed buttons', async () => {
  SettingsPanel.createOrShow({} as any, {
    bridge: { getSnapshot: async () => ({ providers: [], mcpServers: [] }) } as any,
    promptAndStoreSecret: async () => false, openTeamFile: () => {},
  }, 'providers');
  await vi.waitFor(() => expect(state.panel.webview.html).toContain('</style>'));

  const html: string = state.panel.webview.html;
  const css = html.match(/<style>([\s\S]*?)<\/style>/)![1];
  const pressedRules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector]) => selector.includes('aria-pressed'));
  expect(pressedRules.map(([, selector]) => selector.trim())).toEqual([
    '.btn[aria-pressed="true"]',
    '.btn[aria-pressed="true"]:hover',
  ]);
  expect(pressedRules[0][2]).toContain('background: var(--vscode-button-background)');
  expect(pressedRules[0][2]).toContain('color: var(--vscode-button-foreground)');
  expect(pressedRules[0][2]).toContain('border-color: var(--vscode-contrastActiveBorder');
  expect(pressedRules[1][2]).toContain('background: var(--vscode-button-hoverBackground');
});

it.each(['win32', 'darwin', 'linux'] as const)('renders explicit Voice input choices and only admits supported OS dictation on %s', async platform => {
  let selected: VoiceDictation = 'unset';
  const os = osDictationHint(platform, true);
  const write = vi.fn(async (_id: string, choice: string) => {
    selected = choice as VoiceDictation;
    return { kind: 'ok', text: 'Saved.', refresh: true } as const;
  });
  const deps = {
    bridge: { getSnapshot: async () => ({ providers: [], mcpServers: [] }) } as any,
    promptAndStoreSecret: async () => false, openTeamFile: () => {},
    getNewWorkDefaults: async () => ({ canUseUnode: false, rows: [{
      id: 'voice' as const, label: 'Voice input', selected, hint: os.message,
      options: [{ value: 'unset', label: 'Not chosen', disabled: true }, { value: 'unode-realtime', label: 'Unode realtime' },
        ...(os.supported ? [{ value: 'os-dictation', label: 'OS dictation' }] : []), { value: 'off', label: 'Off' }],
    }] }),
    saveNewWorkDefault: write,
  };
  SettingsPanel.createOrShow({} as any, deps, 'providers', true);
  await vi.waitFor(() => expect(state.panel.webview.html).toContain('<select id="voiceInputSettings"'));
  const html = state.panel.webview.html;
  expect(html).toContain('value="unset" selected disabled');
  expect(html.includes('value="os-dictation"')).toBe(platform === 'win32');
  expect(html.includes('Win+H')).toBe(platform === 'win32');
  await state.receive?.({ command: 'credentialDisplayReady' });
  expect(state.panel.webview.postMessage).toHaveBeenCalledWith({ command: 'focusVoiceInput' });
  const change = (value: string) => {
    const latest = state.panel.webview.postMessage.mock.calls.map(([msg]: [any]) => msg).findLast((msg: any) => msg.command === 'providerSections');
    const revision = latest?.sections.find((section: any) => section.key === 'default:voice')?.version ?? 1;
    return state.receive?.({ command: 'providerAction', action: 'saveNewWorkDefault', cardId: 'default:voice', revision, value, clickId: value });
  };
  await change('os-dictation');
  expect(write).toHaveBeenCalledTimes(platform === 'win32' ? 1 : 0);
  await change('unset');
  await change('off');
  expect(write).toHaveBeenLastCalledWith('voice', 'off');
  SettingsPanel.createOrShow({} as any, deps, 'providers', true);
  expect(state.panel.webview.postMessage).toHaveBeenCalledWith({ command: 'selectTab', tab: 'providers', tabRevision: 1 });
  expect(write).toHaveBeenCalledTimes(platform === 'win32' ? 2 : 1);
});
