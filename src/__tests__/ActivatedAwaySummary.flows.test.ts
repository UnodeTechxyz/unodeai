import { expect, it, vi } from 'vitest';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import type { AwayReceipt } from '../views/AwaySummaryHost';
import { chatScreen, context, installActivatedExtension, pumpWhile, requests, scripts, workspace } from './support/activatedHarness';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

const windowState = { focused: false };
let windowChanged: (state: typeof windowState) => void;
host.overrides['vscode.window.state'] = windowState;
host.overrides['vscode.window.onDidChangeWindowState'] = (listener: typeof windowChanged) => {
  windowChanged = listener;
  return { dispose() {} };
};

let screen: ReturnType<typeof chatScreen>;
installActivatedExtension(host, ({ chatProvider }) => { screen = chatScreen(chatProvider, { readable: true }); },
  { sidebarInitiallyVisible: false });

it('keeps the departure when Open Chat takes the person back to a reply that finished while away', async () => {
  const config = host.overrides['vscode.workspace.getConfiguration'] as (section: string) => {
    update(key: string, value: unknown): Promise<void>;
  };
  await config('unode').update('workbench.autoOpen', false);
  const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
  const visit = () => state.get<{ at: string; away?: { from: string } }>('unode.awaySummary.visit.v1');
  const saved = () => state.keys().filter(key => key.startsWith('unode.awaySummary.receipt.v1.')).map(key => state.get<AwayReceipt>(key));
  let reply!: () => void;
  const held = new Promise<void>(resolve => { reply = resolve; });
  scripts.set('pm-model', async () => { await held; return { text: 'Reply completed during absence.' }; });
  try {
    windowState.focused = true;
    for (const listener of screen.page().listeners.focus ?? []) listener({});
    await screen.pump();
    expect(visit()?.away).toBeUndefined();
    await screen.send('Check the release notes.');
    await pumpWhile(() => !requests.some(request => request.model === 'pm-model'), screen.pump);
    windowState.focused = false;
    windowChanged(windowState);
    await screen.pump();
    const departure = visit()?.away?.from;
    expect(departure).toBeDefined();
    reply();
    await pumpWhile(() => !screen.footers().some(footer => footer.includes('Finished')), screen.pump);
    expect(screen.transcript()).toContain('Reply completed during absence.');
    expect(saved()).toEqual([]);
    windowState.focused = true;
    const openChat = host.commands.get('unode.openChat');
    expect(openChat).toBeDefined();
    await openChat!();
    await screen.pump();
    expect(saved()).toEqual([]);
    for (const listener of screen.page().listeners.focus ?? []) listener({});
    await pumpWhile(() => saved().length === 0, screen.pump, {
      detail: () => JSON.stringify(visit()),
    });
    expect(saved()).toHaveLength(1);
    expect(saved()[0]?.summary.period.from).toBe(departure);
    expect(screen.page().elements.get('awaySummaryCard')?.hidden).toBe(false);
  } finally {
    reply();
  }
}, 60_000);
