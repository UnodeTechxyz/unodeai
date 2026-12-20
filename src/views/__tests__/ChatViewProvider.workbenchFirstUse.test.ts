import { projectionFixture, projectedRows } from './support/transcriptFixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FirstUseView } from '../../firstUse/FirstUseController';
import type { ProjectFacts } from '../../firstUse/projectOverview';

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
import { parseChatWebviewInboundMessage } from '../chatWebviewProtocol';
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

function overviewCard(facts: ProjectFacts) {
  const chat = provider({ ...GOAL_VIEW, phase: 'connect', taskKind: 'project',
    overview: { kind: 'result', folder: 'Project', facts, canChoose: false },
  });
  chat.openWorkbench(true);
  const html = created.at(-1)!.panel.webview.html as string;
  const page = bootWebviewScript(html, { bodyClasses: ['container-workbench'] });
  const data = projectionFixture(page, chat.currentState(), projectedRows(chat));
  for (const listener of page.listeners.message ?? []) listener({ data });
  return descendants(page.elements.get('transcript')).find(node => node.className === 'fu-card fu-overview');
}

const unknownFiles: ProjectFacts = { kind: 'facts', folders: [], office: [0, 0, 0], partial: false, commands: [] };

it.each([
  ['Office files', { ...unknownFiles, office: [0, 1, 0] }, '1 spreadsheet'],
  ['folders', { ...unknownFiles, folders: ['src'] }, 'src'],
] as const)('omits the fallback when the overview has %s', (_kind, facts, expected) => {
  const card = overviewCard({ ...facts, office: [...facts.office], folders: [...facts.folders] });
  expect(text(card)).toContain(expected);
  expect(text(card)).not.toContain('No description or start commands found.');
});

it('shows one plain line when the overview has no facts', () => {
  expect(overviewCard(unknownFiles).children.map((node: any) => [node.className, node.textContent]))
    .toEqual([['', 'No description or start commands found.']]);
});

it('renders the invocation above the weaker script body', () => {
  const card = overviewCard({ ...unknownFiles, commands: [
    { source: 'package.json', name: 'dev', invocation: 'pnpm run dev', text: 'vite --host' },
  ] });
  const row = descendants(card).find(node => node.className === 'fu-overview-command');
  expect(row?.children.map((node: any) => [node.className, node.textContent]))
    .toEqual([['', 'pnpm run dev'], ['fu-note', 'vite --host']]);
});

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
      .toEqual(['1 Task']);
    expect(descendants(transcript).filter((node) => node.type === 'button' && node.className === 'fu-suggestion')
      .map(node => node.dataset.firstUseAction)).toEqual(['choose-project', 'choose-bug', 'choose-spreadsheet']);
    expect(descendants(transcript).filter(node => node.getAttribute?.('class') === 'fu-icon')
      .map(node => [node.getAttribute('aria-hidden'), node.getAttribute('stroke')]))
      .toEqual(Array.from({ length: 3 }, () => ['true', 'currentColor']));
    const input = page.elements.get('input') as any;
    const send = page.elements.get('send') as any;
    expect(input.disabled).toBe(false);
    expect(send.disabled).toBe(true);
    expect(send).toMatchObject({ textContent: 'Continue', title: 'Choose a task or write your own.' });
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

  it('keeps Task available in Connect and marks it done once a task is chosen', () => {
    const firstUse: FirstUseView = { ...GOAL_VIEW, phase: 'connect', connectReturn: { kind: 'task' } };
    const chat = provider(firstUse);
    chat.openWorkbench(true);
    const page = bootWebviewScript(created[0].panel.webview.html, { bodyClasses: ['container-workbench'] });
    const shell = chat.currentState();
    const post = (next: FirstUseView) => {
      const data = projectionFixture(page, { ...shell, firstUse: next }, projectedRows(chat));
      for (const listener of page.listeners.message ?? []) listener({ data });
      return descendants(page.elements.get('transcript')).find(node => node.className === 'fu-steps').children;
    };

    const [task, connect] = post(firstUse);
    expect(task.className).not.toBe('fu-done');
    expect(text(task)).toBe('1 Task');
    expect(connect.getAttribute('aria-current')).toBe('step');
    expect(task.children[0].dataset.firstUseAction).toBe('change-task');
    page.dispatchElementEvent(task.children[0], 'click');
    expect(page.postedMessages).toContainEqual({ command: 'firstUseAction', action: 'change-task', page: expect.any(String) });

    const [draft] = post({ ...firstUse, taskKind: 'own', text: 'Draft task' });
    expect(draft.className).not.toBe('fu-done');
    const [chosen] = post({ ...firstUse, taskKind: 'own', text: 'Draft task', connectReturn: { kind: 'task', resume: true } });
    expect(chosen.className).toBe('fu-done');
    expect(text(chosen)).toBe('✓ Task');
  });

  it('posts valid protocol messages from every enabled first-use button', () => {
    const connection = { id: 'unode', label: 'Unode', model: 'example' };
    const connect: Partial<FirstUseView> = { phase: 'connect', connections: [
      { id: connection.id, label: connection.label, website: true }, { id: 'roam', label: 'Roam', status: 'saved' },
      { id: 'claude-cli', label: 'Claude Code', installCommand: 'install-claude' },
    ] };
    const roles = ['pm', 'generalist', 'reviewer', 'solo'].map((roleKey, roleIndex) => ({
      roleKey, roleIndex, label: roleKey, connectionId: connection.id, connectionLabel: connection.label,
      model: connection.model, usesDefault: true,
    }));
    const plan = { phase: 'start', text: 'Review the project', taskKind: 'own', startOfferId: 'plan-offer', roles } as const;
    const project = { phase: 'connect', taskKind: 'project', text: 'Explain this project' } as const;
    const result = { kind: 'result', folder: 'Project', canChoose: true } as const;
    const states: [string, Partial<FirstUseView>][] = [
      ['fresh', {}],
      ['task draft', { taskKind: 'own', text: 'Draft task', savedOwnTask: true }],
      ['folder needed', { workspace: 'folder', text: 'Draft task' }],
      ['choose connection', connect],
      ['key needed', { ...connect, pasteKey: connection, keyPageConnectionId: connection.id }],
      ['coding tool missing', { ...connect, installCli: 'claude-cli' }],
      ['key retry', { ...connect, keySaveFailed: { id: connection.id }, keyPageConnectionId: connection.id }],
      ['connection retry', { ...connect, pasteKey: connection, connectionCheckFailed: true, error: 'Try again.' }],
      ['role connection', { ...connect, phase: 'connect', taskKind: plan.taskKind, text: plan.text,
        connectReturn: { kind: 'role', roleIndex: 1, roleKey: 'generalist' } }],
      ['plan', plan],
      ['plan role editor', { ...plan, roleEditor: { roleIndex: 1, connectionId: connection.id,
        model: connection.model, connections: [connection] } }],
      ['blocked plan', { ...plan, teamBlocked: 'Choose a model.', soloBlocked: 'Choose a model.' }],
      ['plan missing a default', { ...plan, defaultMissing: true, teamBlocked: 'Connect an AI.', soloBlocked: 'Connect an AI.' }],
      ['returning team', { returning: { id: 'team-offer', label: 'Load your team: Saved team', detail: 'Used last' } }],
      ['overview closed', { ...project, phase: 'task' }],
      ['overview choose', { ...project, overview: { kind: 'choose' } }],
      ['overview loading', { ...project, overview: { kind: 'loading', folder: 'Project' } }],
      ['overview facts', { ...project, overview: { ...result, facts: unknownFiles } }],
      ['overview empty', { ...project, overview: { ...result, facts: { kind: 'empty' } } }],
      ['overview unreadable', { ...project, workspace: 'trust', overview: { ...result, facts: { kind: 'unreadable' } } }],
    ];
    for (const [name, state] of states) {
      const firstUse = { ...GOAL_VIEW, ...state };
      const chat = provider(firstUse);
      chat.openWorkbench(true);
      const page = bootWebviewScript(created.at(-1)!.panel.webview.html, { bodyClasses: ['container-workbench'] });
      const nodes = descendants(page.elements.get('transcript'));
      const steps = nodes.find(node => node.className === 'fu-steps').children.map((item: any) => item.children[0]);
      const expected = firstUse.phase === 'task' ? ['Connect'] : firstUse.phase === 'connect' ? ['Task'] : ['Task', 'Connect'];
      expect(steps.filter((step: any) => step.type === 'button' && !step.disabled)
        .map((step: any) => text(step.children[1])), name).toEqual(expected);
      const buttons = nodes.filter(node => node.type === 'button');
      if (firstUse.phase === 'task') buttons.push(page.elements.get('send'));
      let posted = 0;
      for (const button of buttons.filter(node => !node.disabled && !node.hidden)) {
        const before = page.postedMessages.length;
        page.dispatchElementEvent(button, 'click');
        const messages = page.postedMessages.slice(before);
        posted += messages.length;
        if (steps.includes(button)) expect.soft(messages, name).toContainEqual(expect.objectContaining({
          command: 'firstUseAction', action: text(button.children[1]) === 'Task' ? 'change-task' : 'change-connection',
        }));
        for (const message of messages) {
          expect.soft(parseChatWebviewInboundMessage(message), `${name}, ${text(button)}: ${JSON.stringify(message)}`)
            .toMatchObject({ ok: true });
        }
      }
      expect(posted, name).toBeGreaterThan(0);

      const busy: FirstUseView = { ...firstUse, checking: firstUse.phase !== 'start', starting: firstUse.phase === 'start' };
      const data = projectionFixture(page, { ...chat.currentState(), firstUse: busy }, projectedRows(chat));
      for (const listener of page.listeners.message ?? []) listener({ data });
      const busySteps = descendants(page.elements.get('transcript')).filter(node => node.className === 'fu-step' && node.type === 'button');
      expect(busySteps.map(step => [text(step.children[1]), step.disabled]), name)
        .toEqual(expected.map(label => [label, true]));
    }
  }, 30_000);

  it('places the own-task label above the input grid in both surfaces', () => {
    const chat = provider();
    const webview = { cspSource: 'test:', asWebviewUri: (uri: unknown) => uri };
    for (const container of ['sidebar', 'workbench']) {
      const html: string = (chat as any).getHtml(webview, container);
      // The DOM stub does not compute CSS. In normal Chat the input and its voice preview share row one.
      expect(html).toContain('#input, #voiceDraftPreview { grid-area: 1 / 1 / 2 / 2; }');
      expect(html).toMatch(/<label id="firstUseOwnLabel" for="input" hidden>Your own task<\/label>\s*<div class="composer" id="composer">\s*<textarea id="input"/);
    }
  }, 30_000);

  function connectNodes(overrides: Partial<FirstUseView> = {}) {
    const firstUse: FirstUseView = {
      ...GOAL_VIEW, phase: 'connect', connections: [
        { id: 'unode', label: 'Unode', website: true },
        { id: 'roam', label: 'Roam', website: true },
        { id: 'claude-cli', label: 'Claude Code', installCommand: 'install-claude' },
      ], ...overrides,
    };
    const chat = provider(firstUse);
    chat.openWorkbench(true);
    const page = bootWebviewScript(created.at(-1)!.panel.webview.html, { bodyClasses: ['container-workbench'] });
    return descendants(page.elements.get('transcript'));
  }

  it('gives the repair, paste or retry action the only filled Connect button', () => {
    for (const [state, action, label] of [
      [{ repair: { title: 'Sign in', detail: '', actionLabel: 'Sign in', kind: 'cli-login', cli: 'claude-cli' } }, 'repair', 'Sign in'],
      [{ pasteKey: { id: 'unode', label: 'Unode' } }, 'paste-key', 'Paste Unode key'],
      [{ pasteKey: { id: 'unode', label: 'Unode' }, keySaveFailed: { id: 'unode' } }, 'paste-key', 'Paste Unode key'],
      [{ connection: { label: 'Unode' }, error: 'We couldn’t connect. Try again.', connectionCheckFailed: true }, 'retry-connection', 'Try again'],
    ] as const) {
      const nodes = connectNodes(state);
      expect(nodes.filter(node => node.type === 'button' && node.className === 'fu-button')
        .map(node => [node.dataset.firstUseAction, node.textContent])).toEqual([[action, label]]);
      if ('error' in state) expect(nodes.find(node => node.getAttribute?.('role') === 'alert')?.textContent).toBe(state.error);
    }
  }, 30_000);

  it('uses a named heading and one instruction for each connection setup state', () => {
    const connection = { label: 'A long saved gateway name' };
    const repair = { title: '', detail: '', actionLabel: '' };
    for (const [state, heading, detail, buttons] of [
      [{ connection, repair: { ...repair, kind: 'set-api-key' } }, connection.label,
        'Add your A long saved gateway name API key to continue.', ['Paste A long saved gateway name key']],
      [{ connection, repair: { ...repair, kind: 'choose-model' } }, connection.label,
        'Choose a model to continue.', ['Choose a model…']],
      [{ connection, repair: { ...repair, kind: 'open-providers' } }, connection.label,
        'Review your connection in Settings.', ['Open Settings']],
      [{ repair: { ...repair, kind: 'cli-login', cli: 'claude-cli' } }, 'Claude Code',
        'Sign in to continue.', ['Sign in', 'Check again']],
      [{ repair: { ...repair, kind: 'cli-login', cli: 'claude-cli', outside: true } }, 'Claude Code',
        'Run the sign-in command in the terminal, then check again.', ['Check again']],
      [{ repair: { ...repair, kind: 'choose-cli', cli: 'claude-cli', cliIssue: 'version' } }, 'Claude Code',
        'Update it to continue.', ['Update Claude Code', 'Choose program…', 'Check again']],
      [{ repair: { ...repair, kind: 'choose-cli', cli: 'claude-cli', cliIssue: 'failed' } }, 'Claude Code',
        'We couldn’t start it. Choose a program or check again.', ['Choose program…', 'Check again']],
    ] as const) {
      const group = connectNodes(state).find(node => node.classList?.contains('fu-connect-detail'));
      expect(group.children[0].children.map((node: any) => node.textContent)).toEqual([heading, detail]);
      expect(group.children[1].children.map((node: any) => node.textContent)).toEqual(buttons);
      const choose = group.children[1].children.find((node: any) => node.dataset.firstUseAction === 'choose-program');
      if (choose) expect(choose.title).toBe('Choose from the programs on this computer.');
      if (buttons.length === 1 && buttons[0] === 'Check again') {
        expect(group.children[1].children[0].className).toBe('fu-button');
      }
    }
  }, 30_000);

  it('renders role descriptions, shared repair, Start reasons and a single Connect action when needed', () => {
    const goal = 'A task with its full text available on hover.';
    const roles = ['pm', 'generalist', 'reviewer', 'solo'].map((roleKey, roleIndex) => ({
      roleKey, roleIndex, label: ['Project Manager', 'Generalist', 'Reviewer', 'Solo'][roleIndex],
      connectionId: 'openai', connectionLabel: 'OpenAI', model: 'example', usesDefault: true,
    }));
    const firstUse = { ...GOAL_VIEW, phase: 'start' as const, text: goal, roles };
    const nodes = (overrides: Partial<FirstUseView> = {}) => {
      const chat = provider({ ...firstUse, ...overrides });
      chat.openWorkbench(true);
      return descendants(bootWebviewScript(created.at(-1)!.panel.webview.html, {
        bodyClasses: ['container-workbench'],
      }).elements.get('transcript'));
    };
    const ready = nodes();
    expect(ready.find(node => node.className === 'fu-task-summary').title).toBe(goal);
    expect(ready.filter(node => node.className === 'fu-role-name').map(node => node.children[1].textContent))
      .toEqual(['Your main contact.', 'Does the work.', 'Checks the work.', 'Works alone, outside the team.']);
    expect(ready.filter(node => node.textContent === 'Uses default')).toHaveLength(0);
    expect(ready.filter(node => node.className === 'fu-role').map(node => node.getAttribute('aria-label')))
      .toEqual(roles.map(row => row.label + ', uses default'));
    const problem = 'Choose an available model for Solo.';
    const blocked = nodes({ teamBlocked: problem, soloBlocked: problem,
      roles: roles.map(row => row.roleKey === 'solo' ? { ...row, repair: 'model', problem, problemSummary: 'Choose an available model.' } :
        row.roleKey === 'reviewer' ? { ...row, usesDefault: false, repair: 'connection',
          problem: 'Reviewer needs an API key.', problemSummary: 'Needs an API key.' } : row) });
    expect(blocked.filter(node => node.textContent === 'Uses default')).toHaveLength(3);
    expect(blocked.find(node => node.dataset.firstUseAction === 'role-repair' && node.dataset.roleIndex === '3').className).toBe('fu-button');
    const reviewer = blocked.find(node => node.getAttribute('aria-label') === 'Reviewer. Reviewer needs an API key.');
    expect(reviewer.children[2].children.map((node: any) => node.textContent)).toEqual(['Fix connection', 'Edit']);
    expect(blocked.filter(node => node.className === 'fu-error fu-role-problem').map(text))
      .toEqual(['! Needs an API key.', '! Choose an available model.']);
    expect(blocked.filter(node => ['start-team', 'start-solo'].includes(node.dataset.firstUseAction)))
      .toEqual(Array.from({ length: 2 }, () => expect.objectContaining({ disabled: true, title: problem })));
    expect(blocked.filter(node => node.textContent === problem)).toHaveLength(1);
    const heading = (rendered: any[]) => rendered.find(node => node.id === 'firstUseHeading').textContent;
    expect([ready, blocked, nodes({ teamBlocked: problem })].map(heading)).toEqual(['Ready to start', 'Almost ready', 'Ready to start']);
    const defaultProblem = 'Choose a default connection to continue.';
    const missing = nodes({ defaultMissing: true, teamBlocked: defaultProblem, soloBlocked: defaultProblem,
      roles: roles.map(row => ({ ...row, issue: 'connection', connectionLabel: undefined })) });
    expect(missing.filter(node => ['start-team', 'start-solo', 'change-connection'].includes(node.dataset.firstUseAction))
      .filter(node => node.className !== 'fu-step').map(node => node.textContent)).toEqual(['Connect an AI']);
    expect(missing.some(node => node.textContent.includes('more model calls'))).toBe(false);
  }, 30_000);

  it('keeps the onboarding spacing, shared columns and whole-line clipping in CSS', () => {
    const chat = provider();
    const html: string = (chat as any).getHtml({ cspSource: 'test:', asWebviewUri: (uri: unknown) => uri }, 'workbench');
    expect(html).toContain('.fu-onboarding .fu-back { display: block; margin: 10px 0 18px; }');
    expect(html).toContain('.fu-connect-group:last-child { border-block-end: 0; }');
    expect(html).toContain('.fu-connect > .fu-task-summary, .fu-connect > .fu-note:not(.fu-guide) { margin-bottom: 14px; }');
    expect(html).toMatch(/\.first-use-block \.fu-guide \{ margin: 14px 0 0;/);
    expect(html).toMatch(/\.fu-start \.fu-role \{\s*display: grid; grid-template-columns: minmax\(105px, 1fr\) minmax\(0, 2fr\) minmax\(180px, 1fr\);/);
    expect(html).toContain('.fu-role-actions { justify-content: flex-end; }');
    expect(html).toContain('.first-use-block.fu-task > .fu-task-link + .fu-note { margin-top: 10px; }');
    expect(html).toContain('.fu-plan-actions > div > .fu-page-action { width: 100%; }');
    expect(html).toContain('-webkit-line-clamp: 3;');
  });
  it('labels the signup row with the visible action', () => {
    const signup = connectNodes().find(node => node.className === 'fu-connect-group'
      && node.children[1]?.children.some((button: any) => button.dataset.firstUseAction === 'provider-website'));
    expect(signup?.children[0].textContent).toBe('New here? Sign up');
  }, 30_000);

  it('names the repeated Unode buttons by action for assistive technology', () => {
    const nodes = connectNodes({ connections: [{ id: 'unode', label: 'Unode', status: 'saved', website: true }] });
    expect(nodes.filter(node => node.type === 'button' && node.dataset.connectionId === 'unode')
      .map(node => [text(node), node.getAttribute('aria-label')])).toEqual([
      ['Unode Saved key', 'Use Unode (saved key)'],
      ['Unode', 'Sign up for Unode'],
      ['Unode', 'Paste your Unode key'],
    ]);
  }, 30_000);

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

  it('offers install instructions, choosing the program and rechecking for either CLI', () => {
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
      const nodes = descendants(page.elements.get('transcript'));
      expect(nodes.filter(node => node.dataset.cli).map(node => node.dataset.cli)).toEqual(['claude-code', 'codex']);
      const instructions = nodes.find(node => node.classList?.contains('fu-connect-detail'));
      const tool = connections.find(option => option.id === installCli)!.label;
      expect(text(instructions.children[0])).toBe(tool + ' We couldn’t find it on this computer.');
      expect(instructions.children[1].children.map((button: any) => [button.textContent, button.dataset.firstUseAction]))
        .toEqual([['Install ' + tool, 'cli-instructions'], ['Choose program…', 'choose-program'], ['Check again', 'check-program']]);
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
    expect(text(transcript), 'sidebar setup summary').toBe('Setup is open in Workbench. Show Workbench');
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
      expect(handlers.action).toHaveBeenCalledExactlyOnceWith('connect', undefined, 'claude-cli', undefined, undefined, undefined);
    }
  });
});
