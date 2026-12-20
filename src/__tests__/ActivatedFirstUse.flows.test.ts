import { describe, expect, it, vi } from 'vitest';

/**
 * v0.9.106 (first use, Owner 2026-11-17; design §9 N2/N3): the first goal through the extension's real entry. The window
 * opens with no agent; activate() runs with only the VS Code API and the model's HTTP endpoint stood in. The person
 * works on the Chat page booted from the HTML the chat view serves: types a goal, presses Send, then a start button.
 * Not a native VS Code host: no window, no real webview, no network. The native reveal, focus, keyboard and widths are
 * N4 field evidence.
 */
const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());

vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.mock('../host/postWriteDiagnosticsSettle', () => ({ POST_WRITE_DIAGNOSTICS_SETTLE_MS: 0 }));

import { DEFAULT_MODEL_TIERS } from '../roles/RoleConfig';
import { FIRST_USE_RECORD_KEY } from '../firstUse/firstUseRecord';
import { FIRST_USE_SUGGESTIONS } from '../firstUse/FirstUseController';
import { FIRST_USE_REVEAL_HANDLED_KEY } from '../firstUse/installCohort';
import { ChatViewProvider } from '../views/ChatViewProvider';
import {
  chatScreen, context, fakeFetch, installActivatedExtension, latestUser, pumpWhile, requests, scripts, workspace,
} from './support/activatedHarness';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { secretStorageKey } from '../secrets/secretStorageKey';
import { TeamViewProvider } from '../views/TeamViewProvider';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * v0.9.106 (the Owner, 2026-11-18): what the window runs and opens, recorded; the stand-ins answer as before. A stored
 * key makes this window an upgrade, which opens nothing by itself (a fresh installation:
 * ActivatedFirstUse.workbench.flows.test.ts).
 */
const executed: unknown[][] = [];
host.overrides['vscode.commands.executeCommand'] = (...args: unknown[]) => {
  executed.push(args);
  return (host.stub('vscode.commands.executeCommand') as (...rest: unknown[]) => unknown)(...args);
};
const panelsOpened: string[] = [];
host.overrides['vscode.window.createWebviewPanel'] = (...args: unknown[]) => {
  panelsOpened.push(String(args[0]));
  return (host.stub('vscode.window.createWebviewPanel') as (...rest: unknown[]) => unknown)(...args);
};
const chatOpenings = () => executed.filter((args) => ['unode.chat.open', 'unode.chat.focus', 'unode.openChat'].includes(String(args[0])));
const workbenchesOpened = () => panelsOpened.filter((viewType) => viewType === ChatViewProvider.workbenchViewType);

let screen: ReturnType<typeof chatScreen>;
let chatProvider: any;
installActivatedExtension(host, (ready) => { chatProvider = ready.chatProvider; screen = ready.screen; }, { agents: [] });

/** The secrets the window sees: every key present, except those a flow removes; stored keys are kept. */
await context.globalState.update('unode.metadataConsentHosts', [{ host: 'www.unodetech.xyz' }, { host: '127.0.0.1' }]);
const missingSecrets = new Set<string>();
const storedSecrets = new Map<string, string>();
Object.assign(context.secrets, {
  get: async (name: string) => storedSecrets.get(name) ?? (missingSecrets.has(name) ? undefined : 'sk-test'),
  store: async (name: string, value: string) => { storedSecrets.set(name, value); },
});

const descendants = (node: any): any[] => (Array.isArray(node?.children) ? node.children : []).flatMap((child: any) => [child, ...descendants(child)]);
const page = () => screen.page();
const transcriptNodes = () => descendants(page().elements.get('transcript'));
const buttons = () => transcriptNodes().filter((node) => node.type === 'button');
const buttonContains = (button: any, label: string) => descendants(button).some(node => node.textContent === label);
const actionButton = (action: string, id?: string) => buttons().find((node) => node.dataset?.firstUseAction === action && (!id || node.dataset.connectionId === id));
const input = () => page().elements.get('input') as any;
const record = () => new RootScopedWorkspaceState(context.workspaceState as never, workspace).get<any>(FIRST_USE_RECORD_KEY);
const agents = () => chatProvider.currentState().agents as Array<{ id: string; name: string; role: string }>;
const command = (name: string) => host.commands.get(name)!;
const config = () => (host.overrides['vscode.workspace.getConfiguration'] as (section?: string) => any)('unode');
/** The Team panel's page as the Team view serves it now. */
const teamHtml = () => String((host.views.get(TeamViewProvider.viewType) as any)._getHtml({ cspSource: 'test:', asWebviewUri: (u: unknown) => u }));
/** The stale reference-price reminder (SpendHost); it is recorded in globalState only when it is shown. */
const staleReminders = () => host.infos.filter((text) => /reference prices UnodeAi shows were captured .* are now stale/.test(text));
const STALE_REMINDED_KEY = 'unode.spend.staleReferenceRemindedAt';

async function typeGoal(text: string) {
  await screen.pump();
  input().value = text;
  page().dispatchElementEvent(input(), 'input');
  page().dispatchElementEvent(input(), 'blur');
  await screen.pump();
}

async function press(action: string, id?: string) {
  await screen.pump();
  const button = actionButton(action, id);
  expect(button, `the ${action} control is on the page`).toBeDefined();
  page().dispatchElementEvent(button, 'click');
  await screen.pump();
}

async function emptyRoster() {
  for (const agent of agents()) await command('unode.agentRemove')(agent.id);
  await pumpWhile(() => agents().length > 0 || !chatProvider.currentState().firstUse?.active, () => screen.pump());
}

const modelRequestsWith = (text: string) => requests.filter((request) => latestUser(request).includes(text));

describe('v0.9.106 first use through activate()', () => {
  it('an upgrade with no agent opens nothing by itself: no Workbench, no sidebar Chat', async () => {
    await pumpWhile(() => context.globalState.get(FIRST_USE_REVEAL_HANDLED_KEY) !== true, () => screen.pump());
    await screen.pump();
    expect(workbenchesOpened()).toEqual([]);
    expect(chatOpenings()).toEqual([]);
  });

  it('discloses the key use before gateway creation and still honors model metadata consent', async () => {
    const modelRequests: Array<{ url: string; key: string | null }> = [];
    vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/models')) {
        modelRequests.push({ url, key: new Headers(init?.headers).get('authorization') });
        return Response.json({ data: [{ id: 'fixture/model' }] });
      }
      return fakeFetch(input, init);
    });
    const saved = { ...host.overrides };
    try {
      for (const [label, gatewayHost, create] of [
        ['Cancelled Gateway', '127.0.0.1', false],
        ['Approved Gateway', '127.0.0.1', true],
        ['Declined Gateway', 'localhost', true],
      ] as const) {
        modelRequests.length = 0;
        const answer = vi.fn().mockResolvedValueOnce(label).mockResolvedValueOnce(`https://${gatewayHost}/fixture/v1`)
          .mockResolvedValueOnce('synthetic-gateway-key');
        const confirm = vi.fn(async () => create ? 'Create gateway' : 'Not now');
        const consent = vi.fn(async () => undefined);
        let cancelPicker: (() => void) | undefined;
        const picker = vi.fn(() => ({
          onDidChangeValue() {}, onDidAccept() {},
          onDidHide(listener: () => void) { cancelPicker = listener; },
          show() {}, dispose() {},
        }));
        host.overrides['vscode.window.showInputBox'] = answer;
        host.overrides['vscode.window.showInformationMessage'] = confirm;
        host.overrides['vscode.window.showQuickPick'] = consent;
        host.overrides['vscode.window.createQuickPick'] = picker;
        await press('other-service');
        await pumpWhile(() => !confirm.mock.calls.length, screen.pump);
        expect(confirm).toHaveBeenCalledWith(expect.stringContaining(`Create ${label} at`), {
          modal: true, detail: 'UnodeAi will next ask this gateway for its models and send your key.',
        }, 'Not now', 'Create gateway');
        if (create) {
          await pumpWhile(() => !cancelPicker, screen.pump);
          if (gatewayHost === '127.0.0.1') {
            await pumpWhile(() => !modelRequests.length, screen.pump);
            expect(modelRequests).toEqual([{ url: 'https://127.0.0.1/fixture/v1/models', key: 'Bearer synthetic-gateway-key' }]);
            expect(consent).not.toHaveBeenCalled();
          } else {
            expect(consent).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ title: 'Allow model metadata requests?' }));
            expect(modelRequests).toEqual([]);
          }
          cancelPicker!();
        } else {
          expect(picker).not.toHaveBeenCalled();
          expect(consent).not.toHaveBeenCalled();
          expect(modelRequests).toEqual([]);
        }
        await pumpWhile(() => chatProvider.currentState().firstUse?.checking, screen.pump);
        expect(modelRequests).toHaveLength(create && gatewayHost === '127.0.0.1' ? 1 : 0);
        expect(chatProvider.currentState().firstUse?.phase).toBe('connect');
        expect(agents()).toEqual([]);
        expect(requests).toEqual([]);
      }
    } finally {
      for (const key of ['showInputBox', 'showInformationMessage', 'showQuickPick', 'createQuickPick']) {
        host.overrides[`vscode.window.${key}`] = saved[`vscode.window.${key}`];
      }
      vi.stubGlobal('fetch', fakeFetch);
    }
  });

  it('shows Connect with the task composer hidden and opens no model request', async () => {
    await pumpWhile(() => !actionButton('connect', 'unode'), () => screen.pump());
    expect(chatProvider.currentState().repair).toBeUndefined();
    expect(page().body.classList.contains('first-use')).toBe(true);
    expect(screen.transcript()).toContain('Choose your AI');
    expect(screen.transcript()).not.toContain('Create a team to start working');
    expect(buttons().at(-1)?.dataset?.setupGuide).toBe('open');
    expect(input().disabled).toBe(true);
    expect((page().elements.get('send') as any).disabled).toBe(true);
    expect(requests).toHaveLength(0);
    // The page hides every other control of the Chat while no agent exists.
    const html = String(chatProvider.getHtml({ cspSource: 'test:', asWebviewUri: (u: unknown) => u }));
    for (const control of ['.topbar', '#sessionSummary', '#autonomyControl', '#commandApprovalControl', '#writeApprovalControl',
      '#codexPermissionControl', '#ctxCompact', '#attach']) {
      expect(html, control).toContain(`body.first-use ${control}`);
    }
  });

  it('with no agent the Team panel has no Status key, and no stale reference-price reminder appears', async () => {
    expect(teamHtml()).toContain('No agents in your team yet.');
    expect(teamHtml()).not.toContain('Status key');
    // The reminder's check runs one view refresh (300 ms) after the roster is restored; give it well over that.
    const until = Date.now() + 1_500;
    await pumpWhile(() => Date.now() < until, () => screen.pump());
    expect(staleReminders(), JSON.stringify(host.infos)).toEqual([]);
    expect(context.globalState.get(STALE_REMINDED_KEY)).toBeUndefined();
  });

  it('Get Started and Open Chat open the goal box instead of asking for a team first; Get Started opens it in the Workbench', async () => {
    host.infos.length = 0;
    expect(await command('unode.onboarding')()).toBe(true);
    expect(workbenchesOpened()).toHaveLength(1);
    expect(chatOpenings()).toEqual([]);
    await command('unode.openChat')();
    // The Workbench is open: Open Chat reveals it, and no second one opens.
    expect(workbenchesOpened()).toHaveLength(1);
    await screen.pump();
    expect(host.infos.filter((text) => /No agents yet|Create a team first/.test(text))).toEqual([]);
    expect(chatProvider.currentState().firstUse?.active).toBe(true);
    expect(agents()).toEqual([]);
    chatProvider.disposeWorkbenchPanel();
    screen = chatScreen(chatProvider);
    await screen.pump();
  });

  it('a saved key goes to Task, a suggestion goes to Start, and a draft survives reloading the page', async () => {
    await press('connect', 'unode');
    await pumpWhile(() => screen.transcript().includes('Choose your AI'), () => screen.pump(), {
      deadlineMs: 5_000,
      detail: () => JSON.stringify({ view: chatProvider.currentState().firstUse, posted: page().postedMessages.slice(-5) }),
    });
    const suggestion = buttons().find((node) => node.className === 'fu-suggestion fu-choice');
    page().dispatchElementEvent(suggestion, 'click');
    await pumpWhile(() => !actionButton('start-team'), () => screen.pump());
    expect(screen.transcript()).toContain(FIRST_USE_SUGGESTIONS[0]);
    expect(requests).toHaveLength(0);
    await press('change-task');
    await pumpWhile(() => input().disabled, () => screen.pump());
    await typeGoal('Summarise the open issues in this project.');
    expect(record()).toMatchObject({ text: 'Summarise the open issues in this project.', step: 'task' });
    screen = chatScreen(chatProvider);
    await screen.pump();
    expect(input().value).toBe('Summarise the open issues in this project.');
    expect(agents()).toEqual([]);
  });

  it('a different connection: the starter team lands on it, the PM gets the goal once, nothing asks afterwards; then the normal Chat returns', async () => {
    const goal = 'Summarise the open issues in this project.';
    scripts.set(DEFAULT_MODEL_TIERS.premium.openai, () => ({ text: 'Here is the summary.' }));
    host.infos.length = 0;
    host.warnings.length = 0;
    await screen.sendBox();
    await pumpWhile(() => !actionButton('start-team'), () => screen.pump());
    expect(actionButton('repair')).toBeUndefined();
    expect(agents()).toEqual([]);
    expect(requests).toHaveLength(0);
    await press('change-connection');
    host.overrides['vscode.window.showQuickPick'] = vi.fn(async (items: any[]) => items.find((item) => item.connectionId === 'openai' || item === 'Choose a connection'));
    page().dispatchElementEvent(buttons().find(node => node.dataset?.setupGuide === 'open'), 'click');
    await pumpWhile(() => input().disabled, () => screen.pump());
    expect(input().value).toBe(goal);
    await screen.sendBox();
    await pumpWhile(() => !actionButton('start-team'), () => screen.pump());
    expect(screen.transcript()).toContain('Connection: OpenAI Compatible API');
    // Two clicks: one start.
    const start = actionButton('start-team');
    page().dispatchElementEvent(start, 'click');
    page().dispatchElementEvent(start, 'click');
    await pumpWhile(() => modelRequestsWith(goal).length === 0, () => screen.pump());
    const team = agents();
    expect(team.map((agent) => agent.role).sort()).toEqual(['custom', 'pm', 'reviewer', 'solo']);
    const routes = chatProvider.deps.listAgents().map((agent: any) => agent.routeLabel);
    expect(new Set(routes)).toEqual(new Set(['OpenAI Compatible API']));
    expect(modelRequestsWith(goal).map((request) => request.model)).toEqual([DEFAULT_MODEL_TIERS.premium.openai]);
    expect(config().inspect('defaultProvider')?.globalValue).toBeUndefined();
    expect(record()).toMatchObject({ text: '', start: { phase: 'accepted', kind: 'team', connectionId: 'openai' } });
    // The admitted message carries the start's request identity; that, not its text, is what a reload looks for.
    const pm = team.find((agent) => agent.role === 'pm')!;
    const requestId = record().start.requestId as string;
    expect(requestId).toBe(`first-use:${record().start.startId}`);
    expect(chatProvider.loadHistory(pm.id).filter((message: any) => message.role === 'user').map((message: any) => [message.text, message.requestId]))
      .toEqual([[goal, requestId]]);
    expect(chatProvider.hasAdmittedRequest(pm.id, requestId)).toBe(true);
    expect(chatProvider.hasAdmittedRequest(pm.id, 'first-use:another-start')).toBe(false);
    // No post-create prompts: no key prompt, no "Send the PM a task", no command-enablement question.
    expect([...host.infos, ...host.warnings].filter((text) => /Team created|API key|Enable command|commands/i.test(text))).toEqual([]);
    // An agent exists: the normal Chat, with nothing of first use.
    await screen.pump();
    expect(chatProvider.currentState().firstUse?.active).toBe(false);
    expect(chatProvider.currentState().firstUse?.readyStrip).toBe('team');
    expect(page().body.classList.contains('first-use')).toBe(false);
    expect(screen.transcript()).not.toContain('What should we do first?');
    // The Team panel shows its Status key again, unchanged. The stale reference-price reminder waits for the next
    // window that opens with an agent (ActivatedExtension.checks.flows.test.ts): it does not interrupt this first task.
    expect(teamHtml()).toContain('<summary>Status key</summary>');
    expect(teamHtml()).toContain('Denied — timed out (⌛)');
    expect(staleReminders()).toEqual([]);
    expect(context.globalState.get(STALE_REMINDED_KEY)).toBeUndefined();
  });

  it('pasting a built-in key makes no request even with saved metadata consent', async () => {
    await emptyRoster();
    const goal = 'List the files that changed this week.';
    await config().update('defaultProvider', 'unode');
    await config().update('commandApproval', 'none');
    missingSecrets.add(secretStorageKey('UNODE_API_KEY'));
    host.overrides['vscode.workspace.isTrusted'] = false;
    scripts.set(DEFAULT_MODEL_TIERS.standard.unode, () => ({ text: 'Two files changed.' }));
    const opened: string[] = [];
    host.overrides['vscode.env.openExternal'] = vi.fn(async (uri: { toString(): string }) => { opened.push(uri.toString()); return true; });
    await press('provider-website', 'unode');
    await pumpWhile(() => !buttonContains(actionButton('paste-key'), 'Paste your Unode key'), () => screen.pump());
    expect(opened).toEqual([expect.stringMatching(/https:\/\/www\.unodetech\.xyz\/register$/)]);
    expect(buttonContains(actionButton('paste-key'), 'Paste your Unode key')).toBe(true);
    const answers = [undefined, 'sk-entered'];
    const prompt = vi.fn(async () => answers.shift());
    host.overrides['vscode.window.showInputBox'] = prompt;
    const fetch = vi.spyOn(globalThis, 'fetch');
    try {
      await press('paste-key');
      await pumpWhile(() => prompt.mock.calls.length < 1 || !actionButton('paste-key'), () => screen.pump());
      expect(record()?.step).toBeUndefined();
      expect(storedSecrets.has(secretStorageKey('UNODE_API_KEY'))).toBe(false);

      await press('paste-key');
      await pumpWhile(() => input().disabled, () => screen.pump());
      expect(prompt).toHaveBeenCalledTimes(2);
      expect(screen.transcript()).toContain('API key saved.');
      expect(fetch, 'a successful first-use paste makes no request').not.toHaveBeenCalled();
      expect(storedSecrets.get(secretStorageKey('UNODE_API_KEY'))).toBe('sk-entered');
      expect(agents()).toEqual([]);
    } finally {
      fetch.mockRestore();
    }
    host.warnings.length = 0;
    await typeGoal(goal);
    await screen.sendBox();
    await pumpWhile(() => !actionButton('start-solo'), () => screen.pump());
    expect(modelRequestsWith(goal)).toHaveLength(0);
    const solo = actionButton('start-solo');
    page().dispatchElementEvent(solo, 'click');
    page().dispatchElementEvent(solo, 'click');
    await pumpWhile(() => modelRequestsWith(goal).length === 0, () => screen.pump());
    expect(agents().map((agent) => agent.role)).toEqual(['solo']);
    expect(modelRequestsWith(goal).map((request) => request.model)).toEqual([DEFAULT_MODEL_TIERS.standard.unode]);
    // Explicit Off stays Off, and nothing asked to relax it.
    expect(config().get('commandApproval')).toBe('none');
    expect(host.warnings.filter((text) => /command/i.test(text))).toEqual([]);
    host.overrides['vscode.workspace.isTrusted'] = true;
    missingSecrets.clear();
    await config().update('commandApproval', undefined);
  });

  it('shows the unique Project Manager by current name and keeps the departing draft', async () => {
    await emptyRoster();
    await press('connect', 'unode');
    await pumpWhile(() => input().disabled, () => screen.pump());
    await typeGoal('Explain the folder.');
    await screen.sendBox();
    await pumpWhile(() => !actionButton('start-team'), () => screen.pump());
    const send = vi.spyOn(chatProvider.deps, 'send').mockImplementation(() => {});
    try {
      await press('start-team');
      await pumpWhile(() => !agents().some(agent => agent.role === 'reviewer'), () => screen.pump());
      const actual = agents();
      const pm = actual.find(agent => agent.role === 'pm')!;
      const peer = actual.find(agent => agent.role === 'reviewer')!;
      const list = chatProvider.deps.listAgents.bind(chatProvider.deps);
      let variant = 'renamed';
      const roster = vi.spyOn(chatProvider.deps, 'listAgents').mockImplementation(() => list().map((agent: any) => {
        if (agent.id === pm.id) return { ...agent, name: 'Morgan', role: variant === 'none' ? 'custom' : 'pm' };
        if (agent.role === 'custom' && variant === 'multiple') return { ...agent, role: 'pm' };
        return agent;
      }));
      try {
        chatProvider.selectAgent(peer.id);
        await pumpWhile(() => !screen.transcript().includes('Your main contact is Morgan.'), () => screen.pump());
        expect(input().placeholder).toContain(peer.name);
        await typeGoal('Draft for the reviewer.');
        const contact = buttons().find(node => node.textContent === 'Talk to Morgan');
        page().dispatchElementEvent(contact, 'click');
        await pumpWhile(() => !(input().placeholder as string).includes('Morgan'), () => screen.pump());
        expect(input().value).toBe('');
        expect(send).toHaveBeenCalledTimes(1);
        chatProvider.selectAgent(peer.id);
        await pumpWhile(() => input().value !== 'Draft for the reviewer.', () => screen.pump());
        for (variant of ['none', 'multiple']) {
          chatProvider.refresh();
          await pumpWhile(() => screen.transcript().includes('Your main contact'), () => screen.pump());
          expect(screen.transcript()).toContain('No messages with this agent yet.');
        }
        variant = 'renamed';
        chatProvider.selectAgent(actual.find(agent => agent.role === 'solo')!.id);
        await screen.pump();
        expect(screen.transcript()).not.toContain('Your main contact');
      } finally { roster.mockRestore(); }
    } finally { send.mockRestore(); }
  });

  it('a single agent added outside the goal box takes the unsent goal into its message box, unsent', async () => {
    await emptyRoster();
    // The person works in the sidebar Chat: the Workbench tab is closed (the stand-in panel has no close event) and is
    // not opened again. A hand-over goes to the page that is shown.
    await config().update('workbench.autoOpen', false);
    chatProvider.workbenchPanel = undefined;
    const goal = 'Plan the next release.';
    await press('connect', 'unode');
    await pumpWhile(() => input().disabled, () => screen.pump());
    await typeGoal(goal);
    const before = requests.length;
    // The person adds one agent another way (here Solo from the Team panel's title bar) before starting the goal.
    host.overrides['vscode.window.showQuickPick'] = vi.fn(async (items: any[]) => items.find((item) => item.connectionId === 'openai'));
    await command('unode.startSolo')();
    await pumpWhile(() => agents().length === 0 || input().value !== goal, () => screen.pump(),
      { detail: () => `agents ${agents().length}; box "${input().value}"; first use ${JSON.stringify(chatProvider.currentState().firstUse)}` });
    const solo = agents().find((agent) => agent.role === 'solo');
    expect(chatProvider.currentState().selectedAgentId).toBe(solo?.id);
    await pumpWhile(() => record()?.text !== '', () => screen.pump());
    expect(requests.slice(before).filter((request) => latestUser(request).includes(goal))).toEqual([]);
    expect(chatProvider.currentState().firstUse).toBeUndefined();
  });

  it.each([
    ['saved', 'unode', 'UNODE_API_KEY', 3],
    ['paste', 'unode', 'UNODE_API_KEY', 3],
    ['paste', 'roam', 'ROAM_API_KEY', 3],
    ['paste', 'openrouter', 'OPENROUTER_API_KEY', 3],
    ['website', 'unode', 'UNODE_API_KEY', 4],
    ['website', 'roam', 'ROAM_API_KEY', 4],
  ] as const)('%s on %s stays within its click target', async (kind, id, secret, limit) => {
    await emptyRoster();
    const secretName = secretStorageKey(secret);
    if (kind !== 'saved') {
      storedSecrets.delete(secretName);
      missingSecrets.add(secretName);
    }
    chatProvider.refresh();
    await pumpWhile(() => !actionButton('connect', id), () => screen.pump());
    const prompt = vi.fn(async () => 'synthetic-key');
    const website = vi.fn(async () => true);
    host.overrides['vscode.window.showInputBox'] = prompt;
    host.overrides['vscode.env.openExternal'] = website;
    let clicks = 0;
    const click = async (action: string, connection?: string) => { clicks++; await press(action, connection); };
    if (kind === 'website') {
      await click('provider-website', id);
      await pumpWhile(() => !descendants(actionButton('paste-key')).some(node => node.textContent?.startsWith('Paste your ')),
        () => screen.pump());
      await click('paste-key');
    } else {
      await click(kind === 'saved' ? 'connect' : 'paste-key', id);
    }
    await pumpWhile(() => input().disabled, () => screen.pump());
    const office = buttons().find(node => buttonContains(node, 'Turn a spreadsheet into a slide'));
    expect(office).toBeDefined();
    clicks++;
    page().dispatchElementEvent(office, 'click');
    await pumpWhile(() => !actionButton('start-solo'), () => screen.pump());
    expect(screen.transcript()).toContain(FIRST_USE_SUGGESTIONS[2]);
    const send = vi.spyOn(chatProvider.deps, 'send').mockImplementation(() => {});
    try {
      await click('start-solo');
      await pumpWhile(() => record()?.step || !send.mock.calls.length, () => screen.pump());
      expect(send).toHaveBeenCalledTimes(1);
      expect(record().start).toMatchObject({ phase: 'accepted', connectionId: id });
      expect(clicks, `${kind} ${id} clicks`).toBeLessThanOrEqual(limit);
      expect(prompt).toHaveBeenCalledTimes(kind === 'saved' ? 0 : 1);
      if (kind !== 'saved') expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ password: true }));
      expect(website).toHaveBeenCalledTimes(kind === 'website' ? 1 : 0);
      if (kind === 'saved') {
        const banner = page().elements.get('firstUseReady');
        expect(banner?.hidden).toBe(false);
        const notice = descendants(banner);
        expect(notice.some(node => node.textContent === 'Solo is ready.')).toBe(true);
        for (const label of ['Show sidebar', 'Open Settings']) {
          page().dispatchElementEvent(notice.find(node => node.textContent === label), 'click');
          await screen.pump();
          expect(banner?.hidden).toBe(false);
        }
        page().dispatchElementEvent(notice.find(node => node.textContent === 'Got it'), 'click');
        await screen.pump();
        expect(banner?.hidden).toBe(true);
        screen = chatScreen(chatProvider);
        await screen.pump();
        expect(page().elements.get('firstUseReady')?.hidden).toBe(true);
      } else {
        expect(page().elements.get('firstUseReady')?.hidden).toBe(true);
      }
    } finally {
      send.mockRestore();
      missingSecrets.clear();
    }
  });

  it.each(['creation', 'admission'] as const)('shows no strip after failed %s', async failure => {
    await emptyRoster();
    await context.globalState.update('unode.firstUseReadySeen', undefined);
    await pumpWhile(() => !actionButton('connect', 'unode'), () => screen.pump());
    await press('connect', 'unode');
    await pumpWhile(() => input().disabled, () => screen.pump());
    await typeGoal('Keep this task.');
    await screen.sendBox();
    await pumpWhile(() => !actionButton('start-solo'), () => screen.pump());
    const admit = vi.spyOn(chatProvider, 'admitFirstUseTask').mockReturnValue('Not admitted.');
    const create = failure === 'creation' ? vi.spyOn(await import('../dialogs'), 'createSoloAgent').mockResolvedValue(undefined as never) : undefined;
    try {
      await press('start-solo');
      await pumpWhile(() => !/No agents were created|Not admitted/.test(
        [screen.transcript(), ...descendants(page().elements.get('firstUseNotice')).map(n => n.textContent)].join(' ')), () => screen.pump());
      expect(page().elements.get('firstUseReady')?.hidden).toBe(true);
      expect(admit).toHaveBeenCalledTimes(failure === 'creation' ? 0 : 1);
    } finally {
      admit.mockRestore();
      create?.mockRestore();
    }
    if (failure === 'creation') await press('change-connection');
  });

  it.each([
    ['unode', 401, 'invalid_api_key', 'Replace key'],
    ['roam', 401, 'invalid_api_key', 'Replace key'],
    ['openrouter', 401, 'invalid_api_key', 'Replace key'],
    ['unode', 403, 'insufficient_user_quota', 'Add funds'],
    ['roam', 403, 'model_not_allowed', 'Open provider settings'],
    ['roam', 401, 'token_quota_exhausted', 'Open provider settings'],
    ['openrouter', 402, 'unknown_code', undefined],
  ] as const)('handles a live %s %i %s refusal', async (id, status, code, label) => {
    await emptyRoster();
    await press('connect', id);
    await pumpWhile(() => input().disabled, () => screen.pump());
    await typeGoal('Summarise this spreadsheet.');
    await screen.sendBox();
    await pumpWhile(() => !actionButton('start-solo'), () => screen.pump());
    const fake = globalThis.fetch;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (!/\/(chat\/completions|responses)\/?$/.test(String(url))) return fake(url, init);
      return new Response(JSON.stringify({ error: { code, message: 'Synthetic refusal' } }), { status });
    });
    const website = vi.fn(async () => true);
    host.overrides['vscode.env.openExternal'] = website;
    try {
      await press('start-solo');
      await pumpWhile(() => !screen.transcript().includes('Original error details'), () => screen.pump(), {
        detail: () => `${screen.transcript()} | paths: ${fetch.mock.calls.map(([url]) => new URL(String(url)).pathname).join(', ')}`,
      });
      const repairs = transcriptNodes().filter(node => node.className === 'fu-gateway');
      expect(repairs, label ? 'a recognised response has one repair' : 'an unrecognised response has no repair').toHaveLength(label ? 1 : 0);
      if (!label) return;
      const connection = chatProvider.deps.listAgents()[0].routeLabel;
      const expected = code === 'model_not_allowed'
        ? "This key or its group is not allowed to use the model. Choose another model or change the key's group on the gateway's site."
        : code === 'token_quota_exhausted' ? `This ${connection} key has too little quota left. Raise its limit or use another key.`
          : code === 'insufficient_user_quota' ? `${connection} reports insufficient account funds.` : `${connection} rejected the key.`;
      expect(descendants(repairs[0]).some(node => node.textContent === expected)).toBe(true);
      expect(descendants(repairs[0]).some(node => node.textContent?.includes('Synthetic refusal'))).toBe(false);
      const button = descendants(repairs[0]).find(node => node.textContent === label);
      expect(button).toMatchObject({ type: 'button', className: 'fu-button fu-secondary' });
      const before = fetch.mock.calls.length;
      page().dispatchElementEvent(button, 'click');
      await screen.pump();
      expect(fetch).toHaveBeenCalledTimes(before);
      if (label === 'Add funds') expect(website).toHaveBeenCalledWith(expect.objectContaining({ path: 'https://www.unodetech.xyz/console/topup' }));
      else expect(executed).toContainEqual(['unode.openSettings', 'providers', id]);
    } finally { fetch.mockRestore(); }
  });
});
