import { publishedProjectionFields, isProjectionState } from '../views/__tests__/support/transcriptFixture';
import { describe, expect, it, vi } from 'vitest';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
// The rendered suggestion follows the completed reply and a separate suggestion response.
vi.setConfig({ testTimeout: 60_000 });
vi.mock('../host/postWriteDiagnosticsSettle', () => ({ POST_WRITE_DIAGNOSTICS_SETTLE_MS: 0 }));

import { recordPanels } from './support/setupGuidePage';
import { secretStorageKey } from '../secrets/secretStorageKey';
import { SettingsPanel } from '../views/SettingsPanel';
import { context, fakeFetch, installActivatedExtension, pumpWhile, replies, requests, scripts } from './support/activatedHarness';

/*
 * v0.9.110 S2 (Codex audit F1): the reply suggestion through the real window. activate(), the registered sidebar, the
 * real session and backend, the real final-reply delivery (inside holdPosts), the real suggestion service on the real
 * one-request transport; only VS Code and HTTP are stood in. The person types and sends, the answer arrives, the
 * suggestion appears as ghost text, and Tab fills an ordinary draft without sending it.
 */

const panels = recordPanels(host);
let screen: any;
let provider: any;
installActivatedExtension(host, (ready) => { screen = ready.screen; provider = ready.chatProvider; });

/** The suggestion model answers as a plain chat completion; everything else is the harness's own scripted model. */
async function withSuggestionModel(input: unknown, init?: { body?: unknown; signal?: AbortSignal }): Promise<Response> {
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { model?: string; stream?: boolean; tools?: unknown } : undefined;
  if (body?.model !== 'sugg-model') return fakeFetch(input, init);
  requests.push(body as never);
  return new Response(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: 'Add a regression test for the parser.' } }],
    usage: { prompt_tokens: 40, completion_tokens: 8 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

it('Environment-only key explains saved-key requirement in the image picker', async () => {
  const originalGet = context.secrets.get;
  const overrideNames = ['vscode.window.showQuickPick', 'vscode.window.showInformationMessage', 'vscode.commands.executeCommand'];
  const overrides = new Map(overrideNames.map(name => [name, host.overrides[name]]));
  const before = requests.length;
  let builder: (typeof panels)[number] | undefined;
  try {
    context.secrets.get = async () => undefined as never;
    vi.stubEnv('UNODE_API_KEY', 'environment-image-fixture');
    const choose = vi.fn(async (items: Array<{ id: string }>) => items.find(item => item.id === 'unode'));
    const message = vi.fn(async (_text: string, action: string) => action);
    const execute = vi.fn((name: string, ...args: unknown[]) => host.commands.get(name)?.(...args));
    host.overrides['vscode.window.showQuickPick'] = choose;
    host.overrides['vscode.window.showInformationMessage'] = message;
    host.overrides['vscode.commands.executeCommand'] = execute;
    await host.commands.get('unode.openAgentBuilder')!('dev');
    builder = panels.find(p => p.viewType === 'unodeAgentBuilder');
    await builder!.receive?.({ command: 'chooseMediaModel', payload: 'image-generation' });
    expect(choose).toHaveBeenCalledOnce();
    expect(message).toHaveBeenCalledWith('This image model needs an API key saved in UnodeAi.', 'Open Settings');
    expect(execute).toHaveBeenCalledWith('unode.openSettings', 'providers', 'unode');
    expect(builder!.posted).not.toContainEqual(expect.objectContaining({ command: 'mediaModelPicked' }));
    expect(requests).toHaveLength(before);
  } finally {
    builder?.dispose();
    SettingsPanel.current?.dispose();
    context.secrets.get = originalGet;
    for (const [name, implementation] of overrides) {
      if (implementation === undefined) delete host.overrides[name];
      else host.overrides[name] = implementation;
    }
    vi.unstubAllEnvs();
  }
});

describe('reply suggestion in the activated window', () => {
  it('Environment-only key explains saved-key requirement for reply suggestions', async () => {
    const config = host.overrides['vscode.workspace.getConfiguration']('unode');
    const originalGet = context.secrets.get;
    const before = requests.filter(request => request.model === 'sugg-model').length;
    try {
      context.secrets.get = async (key?: string) => key === secretStorageKey('UNODE_API_KEY') ? undefined as never : originalGet();
      vi.stubEnv('UNODE_API_KEY', 'environment-suggestion-fixture');
      await config.update('replySuggestions.model', { connectionId: 'unode', modelId: 'sugg-model' });
      await host.commands.get('unode.openSettings')!('providers');
      const panel = panels.filter(p => p.viewType === 'unodeSettings').at(-1)!;
      await vi.waitFor(() => {
        expect(panel.webview.html).toContain('Reply suggestions need an API key saved in UnodeAi.');
        expect(panel.webview.html).toContain('data-key-settings-provider="unode"');
      }, { timeout: 10_000 });
      expect(requests.filter(request => request.model === 'sugg-model')).toHaveLength(before);
    } finally {
      await config.update('replySuggestions.model', undefined);
      context.secrets.get = originalGet;
      SettingsPanel.current?.dispose();
      vi.unstubAllEnvs();
    }
  });

  it('typed message, Send, the real final delivery, ghost text, Tab: an ordinary draft, and nothing sent', async () => {
    vi.stubGlobal('fetch', withSuggestionModel);
    try {
      const timeline: Array<{ command: string; running?: string[] }> = [];
      const view = provider.sidebarView;
      const post = view.webview.postMessage;
      view.webview.postMessage = (message: any) => {
        timeline.push({ command: message.command, ...(isProjectionState(message.command) ? { running: publishedProjectionFields(message).runningAgentIds } : {}) });
        return post(message);
      };
      const config = (host.overrides['vscode.workspace.getConfiguration'] as Function)('unode');
      await config.update('replySuggestions.model', { connectionId: 'unode', modelId: 'sugg-model' });
      scripts.set('pm-model', () => ({ text: 'The parser is fixed.' }));
      await screen.select('pm');
      const typed = screen.page();
      (typed.elements.get('input') as any).value = 'Fix the parser.';
      typed.dispatchElementEvent(typed.elements.get('input'), 'input', {});
      await screen.sendBox();
      await pumpWhile(() => !replies('pm').includes('The parser is fixed.'), screen.pump);
      const page = screen.page();
      const box = page.elements.get('replySuggestion') as any;
      const ghost = () => (box.hidden === false ? String((page.elements.get('replySuggestionText') as any).textContent ?? '') : '');
      await pumpWhile(() => ghost() === '', screen.pump);

      // The offer came after the state that shows the PM idle, and exactly one suggestion request was made.
      const offered = timeline.findIndex((item) => item.command === 'replySuggestionOffer');
      const stateBefore = timeline.slice(0, offered).findLast((item) => isProjectionState(item.command));
      expect(stateBefore?.running).not.toContain('pm');
      const suggestionRequests = requests.filter((request) => request.model === 'sugg-model');
      expect(suggestionRequests).toHaveLength(1);
      expect((suggestionRequests[0] as unknown as { tools?: unknown; stream?: boolean }).tools).toBeUndefined();
      expect(JSON.stringify(suggestionRequests[0].messages)).toContain('The parser is fixed.');
      expect(ghost()).toBe('Add a regression test for the parser.');

      // Tab fills the draft; nothing is sent, and the PM starts no turn.
      const sendsBefore = page.postedMessages.filter((message: any) => message.command === 'send').length;
      const pmRequestsBefore = requests.filter((request) => request.model === 'pm-model').length;
      const event = { key: 'Tab', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, isComposing: false, preventDefault: vi.fn() };
      page.dispatchElementEvent(page.elements.get('input'), 'keydown', event);
      await screen.pump();
      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect((page.elements.get('input') as any).value).toBe('Add a regression test for the parser.');
      expect(ghost()).toBe('');
      expect(page.postedMessages.filter((message: any) => message.command === 'send')).toHaveLength(sendsBefore);
      expect(requests.filter((request) => request.model === 'pm-model')).toHaveLength(pmRequestsBefore);
      expect(replies('pm').at(-1)).toBe('The parser is fixed.');
    } finally {
      vi.stubGlobal('fetch', fakeFetch);
    }
  });
});
