import { expect, it, vi } from 'vitest';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

import { ChatViewProvider } from '../views/ChatViewProvider';
import { chatScreen, installActivatedExtension, requests } from './support/activatedHarness';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let screen: ReturnType<typeof chatScreen>;
let provider: ChatViewProvider;
installActivatedExtension(host, ready => { screen = ready.screen; provider = ready.chatProvider; });

it('activation refuses voice in both composers without sending or changing the draft', async () => {
  await screen.select('dev');
  await screen.pump();
  const workbench = chatScreen({
    resolveWebviewView(view: any) {
      host.overrides['vscode.window.createWebviewPanel'] = (viewType: string) => {
        expect(viewType).toBe(ChatViewProvider.workbenchViewType);
        return { visible: true, viewColumn: 1, webview: view.webview,
          onDidChangeViewState: view.onDidChangeVisibility, onDidDispose: () => ({ dispose() {} }), reveal() {} };
      };
      try { provider.openWorkbench(false); }
      finally { delete host.overrides['vscode.window.createWebviewPanel']; }
    },
  });
  const before = requests.length;
  for (const [container, surface] of [['sidebar', screen], ['workbench', workbench]] as const) {
    await surface.pump();
    const page = surface.page();
    const input = page.elements.get('input')!;
    input.value = 'unsent draft';
    page.dispatchElementEvent(input, 'input');
    await surface.pump();
    for (const id of ['voiceStart', 'voiceStatus', 'voiceDescription', 'voiceStop', 'voiceTranscribe', 'voiceCancel']) {
      expect(page.elements.has(id)).toBe(false);
    }
    expect(page.postedMessages.filter((value: any) => value.command.startsWith('voice'))).toHaveLength(0);
    const received: unknown[] = [];
    page.listeners.message.push((event: any) => received.push(event.data));
    const generation = (provider as any).voiceGenerations.get(container);
    page.postedMessages.push({ command: 'voiceVisible', generation }, { command: 'voiceStart', generation });
    await surface.pump();
    expect(received).toContainEqual(expect.objectContaining({ command: 'voiceAvailability', generation, reason: 'Voice input is disabled in this release.' }));
    expect(received).toContainEqual(expect.objectContaining({ command: 'voiceState', generation, state: 'error', status: 'Voice input is disabled in this release.' }));
    expect(input.value).toBe('unsent draft');
  }
  expect(requests).toHaveLength(before);
});
