import { projectionFixture, projectedRows } from './support/transcriptFixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FirstUseView } from '../../firstUse/FirstUseController';

/*
 * v0.9.106 (the Owner, 2026-11-18): first use opens in the Workbench, the editor-area tab, not in the sidebar Chat. The
 * Workbench page serves the same first-use screen as the sidebar: the goal heading, the suggestions, the box and Send.
 * The fresh-install opening keeps the focus where the person has it; an open Workbench is revealed, never doubled.
 * The rendered Workbench layout (floating and in-column composer) is checked in headless Edge; here the page's script.
 */
const created: Array<{ viewType: string; showOptions: unknown; panel: any }> = [];

vi.mock('vscode', () => ({
  ViewColumn: { Active: -1, One: 1 },
  commands: { executeCommand: vi.fn() },
  window: {
    createWebviewPanel: vi.fn((viewType: string, _title: string, showOptions: unknown) => {
      const panel = {
        title: 'UnodeAi Workbench', visible: true, active: true, viewColumn: 1,
        reveal: vi.fn(), dispose: vi.fn(),
        onDidDispose: () => ({ dispose() {} }),
        onDidChangeViewState: () => ({ dispose() {} }),
        webview: {
          options: {}, html: '', cspSource: 'test:', asWebviewUri: (uri: unknown) => uri,
          posted: [] as unknown[],
          postMessage: vi.fn(async (message: unknown) => { panel.webview.posted.push(message); return true; }),
          onDidReceiveMessage: () => ({ dispose() {} }),
        },
      };
      created.push({ viewType, showOptions, panel });
      return panel;
    }),
    showInformationMessage: vi.fn(), showErrorMessage: vi.fn(), showWarningMessage: vi.fn(),
  },
}));

import { ChatViewProvider } from '../ChatViewProvider';
import { bootWebviewScript } from './support/webviewBoot';

const GOAL_VIEW: FirstUseView = { active: true, text: '', revision: 1, phase: 'task', suggestions: ['One', 'Two', 'Three'] };

function provider(firstUse = GOAL_VIEW, handlers = { draft: vi.fn(), action: vi.fn(), handoverResult: vi.fn() }) {
  const chat = new ChatViewProvider({} as never, {
    listAgents: () => [],
    send() {}, interject() {}, interrupt() {}, onReply: () => ({ dispose() {} }),
    state: { get: () => undefined, update: async () => {} },
    getApprovals: () => ({ command: 'ask', write: 'none' }), setApproval() {},
    firstUse: { view: () => firstUse, ...handlers },
  } as never);
  (chat as any).rosterLoaded();
  return chat;
}

const descendants = (node: any): any[] => (Array.isArray(node?.children) ? node.children : []).flatMap((child: any) => [child, ...descendants(child)]);
const text = (node: any): string => [node?.textContent, ...(Array.isArray(node?.children) ? node.children.map(text) : [])].filter(Boolean).join(' ');

describe('v0.9.106 first use in the Workbench', () => {
  beforeEach(() => { created.length = 0; });

  it('the Workbench page with no agent shows the first-use block, the box and Send', () => {
    const chat = provider();
    chat.openWorkbench(true);
    expect(created.map((entry) => entry.viewType)).toEqual([ChatViewProvider.workbenchViewType]);
    const { panel } = created[0];
    const html = String(panel.webview.html);
    expect(html).toContain('<body class="container-workbench">');
    const page = bootWebviewScript(html, { bodyClasses: ['container-workbench'] });
    // What the host posted to this page, and the state as it is now.
    for (const message of [...panel.webview.posted, projectionFixture(page, chat.currentState(), projectedRows(chat))]) {
      for (const listener of page.listeners.message ?? []) listener({ data: message });
    }
    expect(page.body.classList.contains('first-use')).toBe(true);
    expect(page.body.classList.contains('first-use-task')).toBe(true);
    const transcript = page.elements.get('transcript');
    expect(text(transcript)).toContain('What should we do first?');
    expect(descendants(transcript).filter(node => node.getAttribute?.('aria-current') === 'step').map(text))
      .toEqual(['2 Choose a task']);
    // The finished step goes back to Connect. The three suggestions and the single setup footer follow.
    expect(descendants(transcript).filter((node) => node.type === 'button').map((node) => node.className))
      .toEqual(['fu-step', 'fu-suggestion fu-choice', 'fu-suggestion fu-choice', 'fu-suggestion fu-choice', 'fu-link']);
    expect(descendants(transcript).filter(node => node.getAttribute?.('class') === 'fu-icon')
      .map(node => [node.getAttribute('aria-hidden'), node.getAttribute('stroke')]))
      .toEqual(Array.from({ length: 3 }, () => ['true', 'currentColor']));
    const input = page.elements.get('input') as any;
    const send = page.elements.get('send') as any;
    expect(input.disabled).toBe(false);
    expect(send.disabled).toBe(false);
    expect(send.hidden).not.toBe(true);
    expect(page.elements.get('composerDock')?.hidden).toBe(false);
  });

  it('shows the composer only for the task phase and normal chat in both containers', () => {
    const chat = provider();
    chat.openWorkbench(true);
    const sidebarHtml: string = (chat as any).getHtml({ cspSource: 'test:', asWebviewUri: (uri: unknown) => uri });
    const shell = chat.currentState();
    for (const [container, html] of [['workbench', created[0].panel.webview.html as string], ['sidebar', sidebarHtml]]) {
      const page = bootWebviewScript(html, { bodyClasses: ['container-' + container] });
      const post = (next: typeof shell) => {
        const data = projectionFixture(page, next, projectedRows(chat));
        for (const listener of page.listeners.message ?? []) listener({ data });
      };
      const dock = page.elements.get('composerDock')!;
      const statuses = page.elements.get('composerStatuses')!;
      const outside = page.elements.get('firstUseComposerStatuses')!;
      const composerShell = page.elements.get('composerShell')!;
      const input = page.elements.get('input')!;
      const send = page.elements.get('send')!;
      const transcript = page.elements.get('transcript');
      expect(html).toContain('#composerDock[hidden] { display: none; }');
      for (const [phase, hidden] of [['connect', true], ['task', false], ['start', true]] as const) {
        post({ ...shell, firstUse: { ...GOAL_VIEW, phase, error: 'Setup needs attention.' } });
        expect(dock.hidden, `${container} ${phase} composer dock`).toBe(hidden);
        expect((hidden ? outside : composerShell).children).toContain(statuses);
        expect(input.hidden).toBe(hidden);
        expect(send.hidden).toBe(hidden);
        expect(page.elements.get('firstUseNotice')?.hidden).toBe(true);
        expect(text(transcript)).toContain('Setup needs attention.');
      }
      post({ ...shell, firstUse: undefined, selectedAgentId: 'pm',
        agents: [{ id: 'pm', name: 'PM', role: 'pm', backend: 'openai' }] });
      expect(dock.hidden, `${container} normal chat composer dock`).toBe(false);
      expect(composerShell.children).toContain(statuses);
      expect(input.disabled).toBe(false);
      expect(send.disabled).toBe(false);
      expect(send.getAttribute('aria-label')).toBe('Send');
    }
  });

  it('keeps draft restoration visible while the composer is hidden in Connect', () => {
    const chat = provider({ ...GOAL_VIEW, phase: 'connect' });
    chat.openWorkbench(true);
    const page = bootWebviewScript(created[0].panel.webview.html, {
      bodyClasses: ['container-workbench'],
      state: { draftsByAgent: { dev: { text: 'Unsent work', editedAt: 5 } } },
    });
    expect(page.elements.get('composerDock')?.hidden).toBe(true);
    expect(page.elements.get('firstUseComposerStatuses')?.children).toContain(page.elements.get('composerStatuses'));
    expect(page.elements.get('draftStatus')).toMatchObject({ hidden: false, textContent: 'Restoring draft...' });
  });

  it('puts either CLI’s install instructions after the two connection cards', () => {
    const chat = provider();
    chat.openWorkbench(true);
    const page = bootWebviewScript(created[0].panel.webview.html, { bodyClasses: ['container-workbench'] });
    const shell = chat.currentState();
    for (const installCli of ['claude-code', 'codex']) {
      const connections = [
        { id: 'claude-code', label: 'Claude Code', installCommand: 'npm install -g @anthropic-ai/claude-code' },
        { id: 'codex', label: 'Codex', installCommand: 'npm install -g @openai/codex' },
      ];
      const data = projectionFixture(page, { ...shell, firstUse: { ...GOAL_VIEW, phase: 'connect', connections, installCli } });
      for (const listener of page.listeners.message ?? []) listener({ data });
      const grid = descendants(page.elements.get('transcript')).find(node => node.className === 'fu-grid');
      const claudeIndex = grid.children.findIndex((node: any) => node.dataset.cli === 'claude-code');
      expect(claudeIndex).toBeGreaterThanOrEqual(0);
      const [claude, codex, instructions] = grid.children.slice(claudeIndex);
      expect([claude.dataset.cli, codex.dataset.cli]).toEqual(['claude-code', 'codex']);
      expect(instructions.className).toBe('fu-card fu-wide');
      const [guidance, command, actions] = instructions.children;
      expect(text(guidance)).toBe('Run this in a terminal, then choose Check again.');
      expect(text(command)).toBe(connections.find(option => option.id === installCli)?.installCommand);
      expect(actions.children.slice(0, 3).map((node: any) => [node.textContent, node.className])).toEqual([
        ['Copy', 'fu-link'], ['Choose program…', 'fu-link'], ['Check again', 'fu-button fu-secondary'],
      ]);
    }
  });

  it('the fresh-install opening keeps the focus; a click takes it; an open Workbench is revealed, not opened again', () => {
    const chat = provider();
    chat.openWorkbench(true);
    expect(created).toHaveLength(1);
    expect(created[0].showOptions).toEqual({ viewColumn: -1, preserveFocus: true });
    chat.openWorkbench(false);
    chat.openWorkbench(true);
    expect(created).toHaveLength(1);
    expect(created[0].panel.reveal.mock.calls).toEqual([[1, false], [1, true]]);

    // A person's own opening (Open Workbench, a roster double-click) is unchanged: the active column, with the focus.
    created.length = 0;
    provider().openWorkbench(false);
    expect(created.map((entry) => entry.showOptions)).toEqual([-1]);
  });

  it('shows only the Workbench link in sidebar setup while the Workbench is visible', () => {
    const chat = provider({ ...GOAL_VIEW, text: 'Draft goal' });
    chat.openWorkbench(true);
    const { panel } = created[0];
    const sidebar = bootWebviewScript((chat as any).getHtml({ cspSource: 'test:', asWebviewUri: (uri: unknown) => uri }));
    const transcript = sidebar.elements.get('transcript');
    expect(text(transcript), 'sidebar setup summary').toBe('Setup is open in the Workbench. Show Workbench');
    const button = descendants(transcript).find(node => node.textContent === 'Show Workbench');
    sidebar.dispatchElementEvent(button, 'click');
    expect(sidebar.postedMessages).toContainEqual({ command: 'firstUseShowWorkbench', page: expect.any(String) });
    expect(sidebar.elements.get('composerDock')?.hidden, 'sidebar setup composer is hidden').toBe(true);

    panel.visible = false;
    const hiddenState = (chat as any).composerStateForContainer(chat.currentState(), 'sidebar');
    const message = projectionFixture(sidebar, hiddenState, projectedRows(chat));
    for (const listener of sidebar.listeners.message ?? []) listener({ data: message });
    expect(text(transcript)).toContain('What should we do first?');
    expect(sidebar.elements.get('composerDock')?.hidden).toBe(false);
    expect(sidebar.elements.get('input')?.value).toBe('Draft goal');

    (chat as any).sidebarView = { visible: true, webview: panel.webview };
    (chat as any).onMessage({ command: 'firstUseShowWorkbench', page: message.page }, 'sidebar');
    expect(panel.reveal).toHaveBeenCalledWith(1, false);
    expect(panel.webview.posted).toContainEqual({ command: 'focusFirstUse' });
  });

  it('accepts first-use actions only from the visible current sidebar or Workbench page', () => {
    const handlers = { draft: vi.fn(), action: vi.fn(), handoverResult: vi.fn() };
    const chat = provider({ ...GOAL_VIEW, phase: 'connect' }, handlers);
    const webview = { cspSource: 'test:', asWebviewUri: (uri: unknown) => uri };
    chat.openWorkbench(true);
    const { panel } = created[0];
    const sidebar = { visible: true, webview: panel.webview };
    (chat as any).sidebarView = sidebar;
    const send = (message: object, source: string) => (chat as any).onMessage(message, source);
    for (const [source, surface] of [['sidebar', sidebar], ['workbench', panel]] as const) {
      const oldPage = projectionFixture(bootWebviewScript((chat as any).getHtml(webview, source)), chat.currentState()).page;
      const currentPage = projectionFixture(bootWebviewScript((chat as any).getHtml(webview, source)), chat.currentState()).page;
      const request = { command: 'firstUseAction', action: 'connect', connectionId: 'claude-cli', page: currentPage };
      handlers.action.mockClear();
      send({ ...request, page: oldPage }, source);
      expect(handlers.action, 'an old page cannot connect').not.toHaveBeenCalled();
      surface.visible = false;
      send(request, source);
      send({ command: 'firstUseAction', action: 'start-solo', page: currentPage, offerId: 'start-offer' }, source);
      expect(handlers.action, 'a hidden page cannot connect').not.toHaveBeenCalled();
      send({ command: 'firstUseDraft', text: 'Keep this goal' }, source);
      send({ command: 'firstUseHandover', revision: 1, applied: true }, source);
      expect(handlers.draft).toHaveBeenLastCalledWith('Keep this goal');
      expect(handlers.handoverResult).toHaveBeenLastCalledWith(1, true);
      surface.visible = true;
      send(request, source);
      expect(handlers.action).toHaveBeenCalledExactlyOnceWith('connect', undefined, 'claude-cli', undefined);
    }
  });
});
