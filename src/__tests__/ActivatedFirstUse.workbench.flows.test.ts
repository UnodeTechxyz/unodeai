import { describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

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
import { FIRST_USE_RECORD_KEY, type FirstUseRecord } from '../firstUse/firstUseRecord';
import { ChatViewProvider } from '../views/ChatViewProvider';
import { TeamViewProvider } from '../views/TeamViewProvider';
import { workspaceRootIdentity } from '../state/WorkspaceRootIdentity';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { base, chatScreen, context, flush, installActivatedExtension, latestUser, pumpWhile, requests, scripts, workspace } from './support/activatedHarness';
import { configureActivatedCli } from './support/activatedCliIsolation';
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
  }, { focus: true });
}

let chatProvider: any;
let sidebar: ReturnType<typeof chatScreen>;
context.globalStorageUri.fsPath = join(base, '.global');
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
const record = () => new RootScopedWorkspaceState(context.workspaceState as never, workspace)
  .get<FirstUseRecord>(FIRST_USE_RECORD_KEY);

const waitForPage = (until: () => boolean) => pumpWhile(() => !until(), screen.pump, {
  deadlineMs: 10_000,
  detail: () => `${until.toString()}\n${screen.transcript()}`,
});
async function press(action: string, id?: string) {
  await waitForPage(() => !!actionButton(action, id) && !actionButton(action, id).disabled);
  const button = actionButton(action, id);
  button.focus();
  page().dispatchElementEvent(button, 'click');
  await screen.pump();
}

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
    expect(context.globalState.get(`unode.workbench.sidebarOffered.${workspaceRootIdentity(workspace)}`)).toBe(true);

    screen = workbenchScreen(workbench);
    await pumpWhile(() => !chatProvider.currentState().firstUse?.active, () => screen.pump());
    await screen.pump();
    expect(page().body.classList.contains('first-use')).toBe(true);
    expect(screen.transcript()).toContain('What should we do first?');
    expect(descendants(page().elements.get('transcript'))).toContainEqual(expect.objectContaining({
      type: 'button', textContent: 'Connect your AI first', dataset: expect.objectContaining({ firstUseAction: 'change-connection' }),
    }));
    expect((page().elements.get('input') as any).disabled).toBe(false);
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

  it('continues a selected suggestion from the empty task box and keeps the saved own task', async () => {
    if (!screen) {
      await pumpWhile(() => workbenches().length === 0, flush, { deadlineMs: 10_000 });
      screen = workbenchScreen(workbenches()[0]);
    }
    await waitForPage(() => !!actionButton('choose-bug'));
    const goal = 'Compare the draft slides with the spreadsheet.';
    const input = page().elements.get('input')!;
    const send = page().elements.get('send')!;
    const enter = () => page().dispatchElementEvent(input, 'keydown', { key: 'Enter', preventDefault() {} });
    expect(send).toMatchObject({ textContent: 'Continue', disabled: true, title: 'Choose a task or write your own.' });
    enter();
    await screen.pump();
    expect(chatProvider.currentState().firstUse?.phase).toBe('task');

    input.value = goal;
    page().dispatchElementEvent(input, 'input');
    await press('choose-bug');
    await press('back');
    await waitForPage(() => !!actionButton('choose-bug'));
    const selected = record();
    expect(selected).toMatchObject({ step: 'task', taskKind: 'bug', ownTask: goal });
    expect(input.value).toBe('');
    expect(send).toMatchObject({ textContent: 'Continue', title: 'Continue with the selected task.', disabled: false });
    expect(send.getAttribute('aria-label')).toBe('Continue');
    input.value = 'Replace the suggestion';
    page().dispatchElementEvent(input, 'input');
    expect(send).toMatchObject({ textContent: 'Continue', disabled: false, title: 'Keep this task and continue.' });
    input.value = '';
    page().dispatchElementEvent(input, 'input');
    page().dispatchElementEvent(input, 'blur');
    await screen.pump();
    expect(record()).toEqual(selected);
    enter();
    await waitForPage(() => !!actionButton('back'));
    expect(record()).toMatchObject({
      step: 'connect', taskKind: 'bug', text: selected!.text, revision: selected!.revision, ownTask: goal,
    });
    await press('back');
    expect(send).toMatchObject({ textContent: 'Continue', disabled: false });
    page().dispatchElementEvent(send, 'click');
    await waitForPage(() => !!actionButton('back'));
    expect(record()).toMatchObject({ step: 'connect', taskKind: 'bug', revision: selected!.revision, ownTask: goal });
    await press('back');
    await press('restore-own-task');
    await waitForPage(() => input.value === goal);
  }, 30_000);

  it('Task and connection survive Back, retry and reload', async () => {
    const goal = 'Compare the draft slides with the spreadsheet.';
    const input = () => page().elements.get('input')!;
    input().value = goal;
    page().dispatchElementEvent(input(), 'input');
    // The suggestion also flushes the text while it is still being edited.
    await press('choose-bug');
    await waitForPage(() => !!actionButton('back'));
    expect(page().activeElement()).toMatchObject({ id: 'firstUseHeading', textContent: 'Choose your AI' });
    expect(record()).toMatchObject({ step: 'connect', taskKind: 'bug', ownTask: goal });
    expect(screen.transcript()).toContain('Your task · Find and fix a bug');
    expect(screen.transcript()).toContain('Your own task is saved on the Task page.');
    await press('back');
    expect(actionButton('choose-bug').getAttribute('aria-pressed')).toBe('true');
    await press('restore-own-task');
    await waitForPage(() => input().value === goal);
    expect(page().activeElement()).toBe(input());
    expect(page().elements.get('send')!.textContent).toBe('Continue');
    page().dispatchElementEvent(page().elements.get('send')!, 'click');
    await waitForPage(() => !!actionButton('paste-key', 'roam'));
    const save = context.secrets.store;
    const prompt = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue('fixture-roam');
    host.overrides['vscode.window.showInputBox'] = prompt;
    context.secrets.store = vi.fn(async () => { throw new Error('fixture storage failure'); });
    try {
      await press('paste-key', 'roam');
      await waitForPage(() => prompt.mock.calls.length === 1 && !chatProvider.currentState().firstUse?.checking);
      expect(record()).toMatchObject({ step: 'connect', text: goal, connectReturn: { kind: 'task', resume: true } });
      await press('paste-key', 'roam');
      await waitForPage(() => screen.transcript().includes('We couldn’t save your API key. Paste it again.'));
      expect(screen.transcript()).toContain(goal);
    } finally {
      context.secrets.store = save;
    }
    const retry = descendants(page().elements.get('transcript')).find(node => node.textContent === 'Paste Roam key' && node.type === 'button');
    expect(retry.dataset.connectionId).toBe('roam');
    page().dispatchElementEvent(retry, 'click');
    await waitForPage(() => !!actionButton('start-solo'));
    expect(prompt.mock.calls).toEqual(Array.from({ length: 3 }, () => [
      expect.objectContaining({ password: true, title: 'UnodeAi – Set key for Roam' }),
    ]));
    expect(record()).toMatchObject({ step: 'start', text: goal, connectionId: 'roam' });
    screen = workbenchScreen(workbenches()[0]);
    await waitForPage(() => !!actionButton('start-solo'));
    expect(screen.transcript()).toContain(goal);
    expect(screen.transcript()).toContain('Default connection · Roam');
    await press('change-task');
    await waitForPage(() => input().value === goal);
    expect(agents()).toEqual([]);
    expect(requests).toEqual([]);
  }, 30_000);

  it('Ready, discovered CLI, pasted key and signup click counts', async () => {
    const opened = vi.fn(async () => true);
    host.overrides['vscode.env.openExternal'] = opened;
    const cli = join(base, process.platform === 'win32' ? 'claude.exe' : 'claude');
    const fixture = join(base, 'first-use-cli.cjs');
    writeFileSync(cli, 'First-use CLI fixture', { mode: 0o700 });
    writeFileSync(fixture, [
      "if (process.argv[2] === '--version') console.log('2.1.326 (Claude Code)');",
      "else if (process.argv[2] === 'auth') console.log(JSON.stringify({ loggedIn: true }));",
      'else process.exitCode = 2;',
    ].join('\n'));
    const probes: string[][] = [];
    configureActivatedCli({ executable: cli, args: () => [fixture], started: args => probes.push(args) });
    await config().update('claudeCliPath', cli);
    const before = () => page().postedMessages.length;
    const actionsSince = (start: number) => page().postedMessages.slice(start)
      .filter((message: any) => message.command === 'firstUseAction').map((message: any) => message.action);
    try {
      // The saved Roam choice from the previous test takes a single task click to reach Start.
      const ready = before();
      await press('choose-spreadsheet');
      await waitForPage(() => !!actionButton('start-solo'));
      expect(actionsSince(ready)).toEqual(['choose-spreadsheet']);
      expect(actionButton('start-team').disabled).toBe(false);
      expect(screen.transcript()).toContain('Your main contact.');
      await press('change-connection');
      await waitForPage(() => !!actionButton('provider-website', 'unode'));
      const options = descendants(page().elements.get('transcript'));
      expect(options.filter(node => node.dataset?.firstUseAction === 'provider-website').map(node => node.dataset.connectionId))
        .toEqual(['unode', 'roam']);
      expect(options.filter(node => node.dataset?.firstUseAction === 'paste-key').map(node => [node.dataset.connectionId, node.className]))
        .toEqual(['unode', 'roam', 'openrouter'].map(id => [id, 'fu-button fu-secondary']));
      expect(options.find(node => node.className === 'fu-connect-pane').children[0].children[0].textContent)
        .toBe('Use an existing connection');
      const signup = before();
      await press('provider-website', 'unode');
      await waitForPage(() => screen.transcript().includes('The provider’s website is open.'));
      expect(opened).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ toString: expect.any(Function) }));
      const paste = descendants(page().elements.get('transcript')).find(node => node.type === 'button' && node.textContent === 'Paste Unode key');
      page().dispatchElementEvent(paste, 'click');
      await waitForPage(() => !!actionButton('start-solo'));
      expect(actionsSince(signup)).toEqual(['provider-website', 'paste-key']);
      expect(record()).toMatchObject({ step: 'start', taskKind: 'spreadsheet', connectionId: 'unode' });

      await press('change-connection');
      const codingTool = () => actionButton('connect', 'claude-cli');
      await waitForPage(() => codingTool()?.children.some((child: any) => child.textContent === 'Found'));
      expect(probes).toEqual([]);
      const discovered = before();
      await press('connect', 'claude-cli');
      await waitForPage(() => !!actionButton('start-solo'));
      expect(actionsSince(discovered)).toEqual(['connect']);
      expect(probes).toEqual([['--version'], ['auth', 'status', '--json']]);
      expect(record()?.connectionId).toBe('claude-cli');
      await press('change-connection');
      await waitForPage(() => codingTool()?.children.some((child: any) => child.textContent === 'Ready'));
      await press('connect', 'claude-cli');
      await waitForPage(() => !!actionButton('start-solo'));
      expect(probes).toHaveLength(2);
      await press('change-connection');
      await press('connect', 'unode');
      await waitForPage(() => !!actionButton('start-solo'));
      expect(agents()).toEqual([]);
      expect(requests).toEqual([]);
    } finally {
      await config().update('claudeCliPath', undefined);
      configureActivatedCli();
      if (actionButton('change-task')) await press('change-task');
      if (actionButton('back')) await press('back');
      keyStored = false;
    }
  }, 30_000);

  const roleButton = (action: string, roleIndex: number) => descendants(page().elements.get('transcript'))
    .find(node => node.dataset?.firstUseAction === action && node.dataset.roleIndex === String(roleIndex));
  const roleField = (label: string) => descendants(page().elements.get('transcript'))
    .find(node => node.getAttribute?.('aria-label') === label);
  async function pressRole(action: string, roleIndex: number) {
    await waitForPage(() => !!roleButton(action, roleIndex) && !roleButton(action, roleIndex).disabled);
    const button = roleButton(action, roleIndex);
    button.focus();
    page().dispatchElementEvent(button, 'click');
    await screen.pump();
  }

  it('Reuse a connection with a different role model', async () => {
    if (!screen) {
      await pumpWhile(() => !workbenches().length, flush, { deadlineMs: 10_000 });
      screen = workbenchScreen(workbenches()[0]);
    }
    keyStored = true;
    const prompt = vi.fn(async () => undefined);
    host.overrides['vscode.window.showInputBox'] = prompt;
    await press('choose-spreadsheet');
    await waitForPage(() => !!actionButton('start-team'));
    const initial = chatProvider.currentState().firstUse.roles;
    await pressRole('edit-role', 2);
    await pressRole('role-connect', 2);
    await press('connect', 'unode');
    await waitForPage(() => !!roleField('Model for Reviewer'));
    expect(prompt).not.toHaveBeenCalled();
    const field = roleField('Model for Reviewer');
    field.value = 'review-fixture-model';
    page().dispatchElementEvent(field, 'input');
    await pressRole('role-apply', 2);
    await waitForPage(() => screen.transcript().includes('review-fixture-model') && !roleField('Model for Reviewer'));
    const roles = chatProvider.currentState().firstUse.roles;
    expect(roles[2]).toMatchObject({ connectionId: 'unode', model: 'review-fixture-model' });
    expect(roles.filter((_: unknown, index: number) => index !== 2))
      .toEqual(initial.filter((_: unknown, index: number) => index !== 2));
    expect(record()?.plan?.roleConnections).toEqual([{ roleIndex: 2, roleKey: 'reviewer', connectionId: 'unode', model: 'review-fixture-model' }]);
    expect(agents()).toEqual([]);
    expect(requests).toEqual([]);
  }, 30_000);

  it('Role editor returns to its row at narrow widths', async () => {
    expect(workbenches()[0].webview.html).toMatch(/@media \(max-width: 480px\)\s*\{\s*\.fu-start \.fu-role, \.fu-role-editor \{ grid-template-columns: minmax\(0, 1fr\)/);
    const previous = record()?.plan;
    await pressRole('edit-role', 2);
    await waitForPage(() => page().activeElement() === roleField('Connection for Reviewer'));
    await pressRole('role-connect', 2);
    expect(record()?.connectReturn).toMatchObject({ kind: 'role', roleIndex: 2 });
    await press('back');
    await waitForPage(() => !!roleField('Connection for Reviewer'));
    expect(page().activeElement()).toBe(roleField('Connection for Reviewer'));
    screen = workbenchScreen(workbenches()[0]);
    await waitForPage(() => !!roleField('Connection for Reviewer'));
    await pressRole('role-cancel', 2);
    await waitForPage(() => !roleField('Connection for Reviewer'));
    expect(page().activeElement()).toBe(roleButton('edit-role', 2));
    expect(record()?.plan).toEqual(previous);
    await pressRole('edit-role', 2);
    await waitForPage(() => !!roleField('Connection for Reviewer'));
    const connection = roleField('Connection for Reviewer');
    expect(connection.children.filter((option: any) => option.textContent === 'Use default')).toHaveLength(1);
    expect(roleField('Use default for Reviewer')).toBeUndefined();
    connection.value = '';
    page().dispatchElementEvent(connection, 'change');
    await pressRole('role-apply', 2);
    await waitForPage(() => !roleField('Connection for Reviewer'));
    expect(record()?.plan?.roleConnections).toEqual([]);
    expect(agents()).toEqual([]);
    expect(requests).toEqual([]);
    await press('change-task');
    keyStored = false;
  }, 30_000);

  it('a missing key offers paste and leaves other connections available without starting a task', async () => {
    const prompt = vi.fn(async () => undefined);
    host.overrides['vscode.window.showInputBox'] = prompt;
    page().dispatchElementEvent(actionButton('change-connection'), 'click');
    await pumpWhile(() => !actionButton('paste-key', 'unode'), screen.pump, { deadlineMs: 10_000 });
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
    await pumpWhile(() => !chatProvider.currentState().firstUse?.active, screen.pump, { deadlineMs: 10_000 });
    if (chatProvider.currentState().firstUse?.phase === 'task') {
      page().dispatchElementEvent(actionButton('change-connection'), 'click');
    }
    await pumpWhile(() => !actionButton('paste-key', 'unode'), screen.pump, { deadlineMs: 10_000 });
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
    expect(sidebar.transcript()).toBe('Setup is open in Workbench. Show Workbench');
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
    await pumpWhile(() => !sidebarButton('start-solo'), sidebar.pump, { deadlineMs: 10_000 });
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
