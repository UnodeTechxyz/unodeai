import { describe, expect, it, vi } from 'vitest';

/**
 * v0.9.106 (the Owner, 2026-11-18): first use opens in the Workbench, the editor-area tab, which is as visible as the
 * setup wizard was; the sidebar Chat is no longer where it starts. Through the extension's real entry, in a window of a
 * fresh installation (nothing in globalState, no global storage, no user setting, no stored key) that opens with no
 * agent: activation opens the Workbench once without taking the focus, its page is the goal box, Get Started and the
 * empty Team panel's button reveal the same Workbench, and the goal written there starts the team, after which the
 * Workbench continues in the project manager's conversation. Not a native VS Code host: the native focus and the
 * editor area are N4 field evidence. An upgrade opens nothing: ActivatedFirstUse.flows.test.ts.
 */
const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());

vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.mock('../host/postWriteDiagnosticsSettle', () => ({ POST_WRITE_DIAGNOSTICS_SETTLE_MS: 0 }));

import { DEFAULT_MODEL_TIERS } from '../roles/RoleConfig';
import { FIRST_USE_REVEAL_HANDLED_KEY } from '../firstUse/installCohort';
import { ChatViewProvider } from '../views/ChatViewProvider';
import { TeamViewProvider } from '../views/TeamViewProvider';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { chatScreen, context, flush, installActivatedExtension, latestUser, pumpWhile, requests, scripts, workspace } from './support/activatedHarness';
import { recordPanels, type RecordedPanel } from './support/setupGuidePage';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** A fresh installation stores no key. The person's key arrives later, before the first start. */
let keyStored = false;
Object.assign(context.secrets, {
  get: async () => (keyStored ? 'sk-test' : undefined),
  store: async () => { keyStored = true; },
});

/** Every command the extension runs through VS Code; Get Started, which the Team panel runs, is the registered one. */
const executed: unknown[][] = [];
host.overrides['vscode.commands.executeCommand'] = (...args: unknown[]) => {
  executed.push(args);
  if (args[0] === 'unode.onboarding' || args[0] === 'unode.showTeamPanel') return host.commands.get(args[0])!();
  return (host.stub('vscode.commands.executeCommand') as (...rest: unknown[]) => unknown)(...args);
};

/** Each webview panel opened: its view type, where and how it was shown, its reveals and what the host posted to it. */
const panels = recordPanels(host);
const workbenches = () => panels.filter((panel) => panel.viewType === ChatViewProvider.workbenchViewType);

/** The Workbench page, booted from the HTML the Workbench panel holds, with the host's messages both ways. */
function workbenchScreen(panel: RecordedPanel) {
  return chatScreen({
    resolveWebviewView(view: any) {
      view.webview.html = panel.webview.html;
      view.webview.onDidReceiveMessage(panel.receive);
      for (const message of panel.posted) view.webview.postMessage(message);
      panel.webview.connect((message: unknown) => view.webview.postMessage(message));
    },
  });
}

let chatProvider: any;
let sidebar: ReturnType<typeof chatScreen>;
installActivatedExtension(host, (ready) => {
  chatProvider = ready.chatProvider;
  sidebar = ready.screen;
}, { agents: [], sidebarInitiallyVisible: false });

const descendants = (node: any): any[] => (Array.isArray(node?.children) ? node.children : []).flatMap((child: any) => [child, ...descendants(child)]);
const agents = () => chatProvider.currentState().agents as Array<{ id: string; name: string; role: string }>;
const config = () => (host.overrides['vscode.workspace.getConfiguration'] as (section?: string) => any)('unode');
const ran = (name: string) => executed.filter((args) => args[0] === name);
let screen: ReturnType<typeof chatScreen>;
const page = () => screen.page();
const actionButton = (action: string, id?: string) => descendants(page().elements.get('transcript'))
  .find((node) => node.type === 'button' && node.dataset?.firstUseAction === action && (!id || node.dataset.connectionId === id));

describe('v0.9.106 first use opens in the Workbench, through activate()', () => {
  it('a fresh installation opens the Workbench once, in the editor area, without taking the focus, on the goal box', async () => {
    await pumpWhile(() => context.globalState.get(FIRST_USE_REVEAL_HANDLED_KEY) !== true || workbenches().length === 0,
      async () => { await new Promise((resolve) => setTimeout(resolve, 5)); },
      { detail: () => `handled ${String(context.globalState.get(FIRST_USE_REVEAL_HANDLED_KEY))}; panels ${JSON.stringify(panels.map((p) => p.viewType))}` });
    const [workbench] = workbenches();
    expect(workbenches()).toHaveLength(1);
    expect(workbench.showOptions).toEqual({ viewColumn: -1, preserveFocus: true });
    expect(workbench.reveals).toEqual([]);
    // The Team view opens without moving the cursor or focusing sidebar Chat.
    expect(workbench.posted.filter((message: any) => message?.command === 'focusFirstUse')).toEqual([]);
    expect([...ran('unode.chat.open'), ...ran('unode.chat.focus'), ...ran('unode.openChat')]).toEqual([]);
    expect(ran('unode.showTeamPanel')).toHaveLength(0);
    expect(ran(`${TeamViewProvider.viewType}.focus`)).toEqual([['unode.teamPanel.focus', { preserveFocus: true }]]);
    expect(new RootScopedWorkspaceState(context.workspaceState as never, workspace).get('unode.workbench.sidebarOffered')).toBe(true);

    screen = workbenchScreen(workbench);
    await pumpWhile(() => !chatProvider.currentState().firstUse?.active, () => screen.pump());
    await screen.pump();
    expect(page().body.classList.contains('first-use')).toBe(true);
    expect(screen.transcript()).toContain('Choose your AI');
    expect(actionButton('paste-key', 'unode')).toBeDefined();
    expect((page().elements.get('input') as any).disabled).toBe(true);
    expect((page().elements.get('send') as any).disabled).toBe(true);
  });

  it('Get Started reveals the same Workbench with the focus in the goal box, also with the Workbench auto-open setting off', async () => {
    await config().update('workbench.autoOpen', false);
    const [workbench] = workbenches();
    const posted = workbench.posted.length;
    expect(await host.commands.get('unode.onboarding')!()).toBe(true);
    await screen.pump();
    expect(workbenches()).toHaveLength(1);
    expect(workbench.reveals).toEqual([[1, false]]);
    expect(workbench.posted.slice(posted).filter((message: any) => message?.command === 'focusFirstUse')).toHaveLength(1);
    expect([...ran('unode.chat.open'), ...ran('unode.chat.focus'), ...ran('unode.openChat')]).toEqual([]);
    await config().update('workbench.autoOpen', undefined);
  });

  it('the empty Team panel\'s "Start your first task" runs Get Started, which reveals the same Workbench', async () => {
    let fromPage: ((message: unknown) => void) | undefined;
    const team = host.views.get(TeamViewProvider.viewType) as TeamViewProvider;
    team.resolveWebviewView({
      visible: true,
      webview: {
        html: '', options: {}, cspSource: 'test:', asWebviewUri: (uri: unknown) => uri, postMessage: () => Promise.resolve(true),
        onDidReceiveMessage: (listener: (message: unknown) => void) => { fromPage = listener; return { dispose() {} }; },
      },
      onDidChangeVisibility: () => ({ dispose() {} }), onDidDispose: () => ({ dispose() {} }), show() {},
    } as never, undefined as never, undefined as never);
    const button = /<button class="cta" data-command="([^"]+)">Start your first task<\/button>/.exec(String((team as any)._getHtml({ cspSource: 'test:', asWebviewUri: (u: unknown) => u } as never)));
    expect(button?.[1]).toBe('getStarted');
    const [workbench] = workbenches();
    const reveals = workbench.reveals.length;
    fromPage!({ command: button![1] });
    await screen.pump();
    expect(ran('unode.onboarding')).toHaveLength(1);
    expect(workbenches()).toHaveLength(1);
    expect(workbench.reveals.slice(reveals)).toEqual([[1, false]]);
  });

  it('a missing key offers paste and leaves other connections available without starting a task', async () => {
    const prompt = vi.fn(async () => undefined);
    host.overrides['vscode.window.showInputBox'] = prompt;
    page().dispatchElementEvent(actionButton('paste-key', 'unode'), 'click');
    await pumpWhile(() => !prompt.mock.calls.length, () => screen.pump());
    await pumpWhile(() => chatProvider.currentState().firstUse?.checking, () => screen.pump());
    expect(chatProvider.currentState().firstUse?.phase).toBe('connect');
    expect(screen.transcript()).toContain('More setup options');
    expect(agents()).toEqual([]);
    expect(requests).toHaveLength(0);
  });

  it('the goal written in the Workbench starts the team there, and the Workbench continues in the project manager\'s conversation', async () => {
    await pumpWhile(() => !workbenches().length, flush);
    screen ??= workbenchScreen(workbenches()[0]);
    await pumpWhile(() => !actionButton('paste-key', 'unode'), screen.pump);
    keyStored = true;
    host.overrides['vscode.window.showInputBox'] = vi.fn(async () => 'synthetic-key');
    page().dispatchElementEvent(actionButton('paste-key', 'unode'), 'click');
    await pumpWhile(() => (page().elements.get('input') as any).disabled, () => screen.pump());
    expect(ran('workbench.view.extension.unode')).toHaveLength(0);
    expect(ran(`${TeamViewProvider.viewType}.focus`)).toHaveLength(1);
    const [workbench] = workbenches();
    const reveals = workbench.reveals.length;
    page().dispatchElementEvent(actionButton('change-connection'), 'click');
    await pumpWhile(() => !actionButton('connect', 'roam'), () => screen.pump());
    page().dispatchElementEvent(actionButton('connect', 'roam'), 'click');
    await pumpWhile(() => (page().elements.get('input') as any).disabled, () => screen.pump());
    expect(ran('unode.showTeamPanel')).toHaveLength(0);
    expect(ran(`${TeamViewProvider.viewType}.focus`)).toHaveLength(1);
    expect(workbench.reveals).toHaveLength(reveals);
    const goal = 'List the open questions in this project.';
    for (const tier of ['premium', 'standard', 'economy'] as const) {
      scripts.set(DEFAULT_MODEL_TIERS[tier].unode, () => ({ text: 'Here are the open questions.' }));
    }
    const input = page().elements.get('input') as any;
    input.value = goal;
    page().dispatchElementEvent(input, 'input');
    page().dispatchElementEvent(input, 'blur');
    await pumpWhile(() => chatProvider.currentState().firstUse?.text !== goal, screen.pump);
    sidebar.setVisible(true);
    await sidebar.pump();
    expect(sidebar.transcript()).toBe('Setup is open in the Workbench. Show Workbench');
    workbench.setVisible(false);
    await sidebar.pump();
    expect(sidebar.transcript()).toContain('What should we do first?');
    expect(sidebar.page().elements.get('input')?.value).toBe(goal);
    workbench.setVisible(true);
    await sidebar.pump();
    const button = descendants(sidebar.page().elements.get('transcript')).find(node => node.textContent === 'Show Workbench');
    sidebar.page().dispatchElementEvent(button, 'click');
    await sidebar.pump();
    expect(workbench.reveals.at(-1)).toEqual([1, false]);
    await screen.sendBox();
    await pumpWhile(() => !actionButton('start-team'), () => screen.pump(),
      { detail: () => `${JSON.stringify(chatProvider.currentState().firstUse)} | ${screen.transcript()}` });
    const oldOffer = chatProvider.currentState().firstUse;
    expect(oldOffer.connection.label).toBe('Roam');
    const staleWorkbenchStart = actionButton('start-team');
    workbench.setVisible(false);
    await sidebar.pump();
    const sidebarButton = (action: string, id?: string) => descendants(sidebar.page().elements.get('transcript'))
      .find(node => node.type === 'button' && node.dataset?.firstUseAction === action && (!id || node.dataset.connectionId === id));
    const staleSidebarStart = sidebarButton('start-solo');
    expect(staleSidebarStart).toBeDefined();
    const sidebarPress = async (action: string, id?: string) => {
      const button = sidebarButton(action, id);
      expect(button).toBeDefined();
      sidebar.page().dispatchElementEvent(button, 'click');
      await sidebar.pump();
    };
    await sidebarPress('change-connection');
    await pumpWhile(() => !sidebarButton('connect', 'unode'), sidebar.pump);
    await sidebarPress('connect', 'unode');
    await pumpWhile(() => chatProvider.currentState().firstUse?.phase !== 'task', sidebar.pump);
    await sidebar.sendBox();
    await pumpWhile(() => !sidebarButton('start-solo'), sidebar.pump);
    expect(chatProvider.currentState().firstUse).toMatchObject({ revision: oldOffer.revision, text: goal, connection: { label: 'Unode' } });
    expect(chatProvider.currentState().firstUse?.startOfferId).not.toBe(oldOffer.startOfferId);

    sidebar.page().dispatchElementEvent(staleSidebarStart, 'click');
    await sidebar.pump();
    expect(sidebar.page().postedMessages).toContainEqual(expect.objectContaining({ action: 'start-solo', offerId: oldOffer.startOfferId }));
    expect({ agents: agents(), starting: chatProvider.currentState().firstUse?.starting },
      'a stale Start from sidebar Chat does not start the task').toEqual({ agents: [], starting: undefined });
    workbench.setVisible(true);
    await screen.pump();
    page().dispatchElementEvent(staleWorkbenchStart, 'click');
    await screen.pump();
    expect(page().postedMessages).toContainEqual(expect.objectContaining({ action: 'start-team', offerId: oldOffer.startOfferId }));
    expect({ agents: agents(), starting: chatProvider.currentState().firstUse?.starting },
      'a stale Start from the Workbench does not start the task').toEqual({ agents: [], starting: undefined });
    expect(requests).toEqual([]);

    page().dispatchElementEvent(actionButton('start-team'), 'click');
    await pumpWhile(() => !requests.some((request) => latestUser(request).includes(goal)), () => screen.pump());
    const pm = agents().find((agent) => agent.role === 'pm');
    expect(pm).toBeDefined();
    await pumpWhile(() => page().body.classList.contains('first-use'), () => screen.pump());
    expect(chatProvider.currentState().selectedAgentId).toBe(pm!.id);
    expect((page().elements.get('agent') as any).value).toBe(pm!.id);
    expect(screen.transcript()).toContain(goal);
    expect(screen.transcript()).not.toContain('What should we do first?');
    expect(workbenches()).toHaveLength(1);
  });
});
