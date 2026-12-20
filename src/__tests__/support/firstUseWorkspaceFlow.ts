import { expect, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIRST_USE_REVEAL_HANDLED_KEY } from '../../firstUse/installCohort';
import { secretStorageKey } from '../../secrets/secretStorageKey';
import { ChatViewProvider } from '../../views/ChatViewProvider';
import { configureActivatedCli } from './activatedCliIsolation';
import { base, chatScreen, context, installActivatedExtension, pumpWhile } from './activatedHarness';
import type { ActivatedHost } from './activatedVscode';
import { recordPanels } from './setupGuidePage';

const descendants = (node: any): any[] => (node?.children ?? []).flatMap((child: any) => [child, ...descendants(child)]);

export function firstUseWorkspaceFlow(host: ActivatedHost, withoutWorkspace: boolean, heading: string, label: string, command: string) {
  host.overrides['vscode.workspace.isTrusted'] = false;
  const run = vi.fn(async (name: string, ..._args: unknown[]) => {
    if (name === 'unode.showTeamPanel') return host.commands.get(name)!();
  });
  host.overrides['vscode.commands.executeCommand'] = run;
  context.globalStorageUri.fsPath = join(base, '.global');
  void context.globalState.update(FIRST_USE_REVEAL_HANDLED_KEY, true);
  Object.assign(context.secrets, { get: async (name: string) => name === secretStorageKey('UNODE_API_KEY') ? 'sk-test' : undefined });
  const panels = recordPanels(host);
  let chat!: ChatViewProvider;
  let sidebar!: ReturnType<typeof chatScreen>;
  installActivatedExtension(host, ({ chatProvider, screen }) => { chat = chatProvider; sidebar = screen; },
    { agents: [], withoutWorkspace, sidebarInitiallyVisible: !withoutWorkspace });
  const config = () => (host.overrides['vscode.workspace.getConfiguration'] as (section: string) => {
    get: (key: string) => unknown;
    update: (key: string, value: unknown) => Promise<void>;
  })('unode');

  function buttons(screen: ReturnType<typeof chatScreen>) {
    return descendants(screen.page().elements.get('transcript')).filter(node => node.type === 'button');
  }
  async function click(screen: ReturnType<typeof chatScreen>, matches: (button: any) => boolean) {
    await screen.pump();
    const button = buttons(screen).find(matches);
    expect(button).toBeDefined();
    expect(button.disabled).toBeFalsy();
    screen.page().dispatchElementEvent(button, 'click');
    await screen.pump();
  }
  const press = (screen: ReturnType<typeof chatScreen>, action: string, connection?: string) =>
    click(screen, button => button.dataset.firstUseAction === action && (!connection || button.dataset.connectionId === connection));
  const assertCard = (screen: ReturnType<typeof chatScreen>) => {
    expect(screen.transcript()).toContain(heading);
    expect(buttons(screen).some(button => button.textContent === label)).toBe(true);
  };

  return {
    state: () => chat.currentState(),
    press,
    chooseTask: (screen: ReturnType<typeof chatScreen>) => click(screen, button => button.dataset.firstUseAction === 'choose-project'),
    assertCard,
    async open() {
      await pumpWhile(() => context.globalState.get(FIRST_USE_REVEAL_HANDLED_KEY) !== true, sidebar.pump);
      if (withoutWorkspace) {
        await config().update('workbench.autoOpen', false);
        await host.commands.get('unode.openChat')!();
        expect(run).toHaveBeenCalledWith('unode.chat.focus');
        expect(panels).toHaveLength(0);
        await host.commands.get('unode.openWorkbench')!();
        expect(run).not.toHaveBeenCalledWith('unode.teamPanel.focus', expect.anything());
        await host.commands.get('unode.closeWorkbench')!();
        await config().update('workbench.autoOpen', true);
      }
      expect(await host.commands.get('unode.onboarding')!()).toBe(true);
      const panel = panels.filter(candidate => candidate.viewType === ChatViewProvider.workbenchViewType).at(-1)!;
      expect(panel).toBeDefined();
      const workbench = chatScreen({
        resolveWebviewView(view: any) {
          view.webview.html = panel.webview.html;
          view.webview.onDidReceiveMessage(panel.receive);
          for (const message of panel.posted) view.webview.postMessage(message);
          panel.webview.connect((message: unknown) => view.webview.postMessage(message));
        },
      });
      expect(panel.showOptions).toBe(-1);
      const teamReveals = () => run.mock.calls.filter(([name]) => name === 'unode.teamPanel.focus');
      expect(teamReveals()).toEqual(withoutWorkspace ? [['unode.teamPanel.focus', { preserveFocus: true }]] : []);
      sidebar.setVisible(true);
      await sidebar.pump();
      expect(sidebar.transcript()).toBe('Setup is open in Workbench. Show Workbench');

      for (const screen of [workbench, sidebar]) {
        panel.setVisible(screen === workbench);
        await screen.pump();
        assertCard(screen);
        const before = run.mock.calls.filter(([name]) => name === command).length;
        await click(screen, button => button.textContent === label);
        expect(run.mock.calls.filter(([name]) => name === command)).toHaveLength(before + 1);
      }
      return { workbench, sidebar, panel, teamReveals };
    },
    async checkCli(screen: ReturnType<typeof chatScreen>) {
      await press(screen, 'change-connection');
      await pumpWhile(() => chat.currentState().firstUse?.phase !== 'connect', screen.pump, { deadlineMs: 10_000 });
      await press(screen, 'connect', 'claude-cli');
      expect(screen.transcript()).toContain('Install Claude Code');
      await press(screen, 'check-program');
      await pumpWhile(() => !!chat.currentState().firstUse?.checking, screen.pump);
      expect(chat.currentState().firstUse?.repair?.title).toMatch(/did not find the Claude CLI/);
      assertCard(screen);

      const executable = join(base, process.platform === 'win32' ? 'claude.exe' : 'claude');
      const standIn = join(base, 'claude-readiness.cjs');
      writeFileSync(executable, 'Activation fixture. Starts are routed to the readiness stand-in.', { mode: 0o700 });
      writeFileSync(standIn, [
        "if (process.argv[2] === '--version') console.log('2.1.326 (Claude Code)');",
        "else if (process.argv[2] === 'auth' && process.argv[3] === 'status') console.log(JSON.stringify({ loggedIn: true }));",
        'else process.exitCode = 2;',
      ].join('\n'));
      configureActivatedCli({ executable, args: () => [standIn] });
      host.overrides['vscode.window.showQuickPick'] = async (items: Array<{ item?: { kind: string } }>) => items.find(item => item.item?.kind === 'browse');
      const browse = vi.fn(async () => [{ fsPath: executable }]);
      host.overrides['vscode.window.showOpenDialog'] = browse;
      const warn = host.overrides['vscode.window.showWarningMessage'] as (...args: unknown[]) => unknown;
      host.overrides['vscode.window.showWarningMessage'] = (message: string, ...args: unknown[]) =>
        args.includes('Use this CLI') ? Promise.resolve('Use this CLI') : warn(message, ...args);
      await press(screen, 'choose-program');
      await pumpWhile(() => chat.currentState().firstUse?.phase !== 'task', screen.pump, {
        detail: () => JSON.stringify({ firstUse: chat.currentState().firstUse, warnings: host.warnings }),
      });
      expect(browse).toHaveBeenCalledOnce();
      expect(config().get('claudeCliPath')).toBe(executable);
      expect(chat.currentState().firstUse?.connection?.label).toBe('Claude Code');
      assertCard(screen);
      await press(screen, 'change-connection');
      await pumpWhile(() => chat.currentState().firstUse?.phase !== 'connect', screen.pump);
      assertCard(screen);
    },
  };
}
