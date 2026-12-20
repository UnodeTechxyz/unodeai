import { expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { FIRST_USE_SUGGESTIONS } from '../firstUse/FirstUseController';
import { FIRST_USE_RECORD_KEY } from '../firstUse/firstUseRecord';
import { DEFAULT_MODEL_TIERS } from '../roles/RoleConfig';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { ChatViewProvider } from '../views/ChatViewProvider';
import { configureActivatedCli } from './support/activatedCliIsolation';
import { base, context, flush, installActivatedExtension, latestUser, pumpWhile, requests, scripts, sibling, workspace } from './support/activatedHarness';
import { recordedChatScreen, recordPanels } from './support/setupGuidePage';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.mock('node:fs/promises', async (load) => {
  const actual = await load<typeof fs>();
  return { ...actual, opendir: vi.fn(actual.opendir) };
});

const panels = recordPanels(host);
const stored = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
await stored.update(FIRST_USE_RECORD_KEY, { text: FIRST_USE_SUGGESTIONS[0], taskKind: 'project', revision: 1, step: 'task' });
let connected = false;
context.secrets.get = async () => connected ? 'sk-test' : undefined;
context.globalStorageUri.fsPath = join(base, '.global');
host.overrides['vscode.workspace.isTrusted'] = false;
let chat: ChatViewProvider;
installActivatedExtension(host, ({ chatProvider }) => { chat = chatProvider; }, { agents: [], sidebarInitiallyVisible: false });

const descendants = (node: any): any[] => (node?.children ?? []).flatMap((child: any) => [child, ...descendants(child)]);
const folder = (fsPath: string, name: string, index: number) => ({
  uri: { fsPath, scheme: 'file', path: fsPath, toString: () => 'file://' + fsPath }, name, index,
});

it('Overview only reads on request', async () => {
  const secretPreview = 'A previewOnly workspace.';
  const scriptPreview = '<script>previewOnly</script>';
  await fs.writeFile(join(workspace, 'README.md'), '[![Build](badge.svg)](build.md)\n\n**A previewOnly workspace.**');
  await fs.writeFile(join(workspace, 'package.json'), JSON.stringify({ scripts: { start: scriptPreview } }));
  await fs.writeFile(join(sibling, 'book.xlsx'), '');
  const opened = vi.mocked(fs.opendir);
  const reads = () => opened.mock.calls.filter(([target]) => target === workspace || target === sibling);
  const workbench = () => panels.find(panel => panel.viewType === ChatViewProvider.workbenchViewType);
  await pumpWhile(() => !workbench(), flush, { deadlineMs: 10_000 });
  const screen = recordedChatScreen(workbench()!, { focus: true });
  const button = (action: string) => descendants(screen.page().elements.get('transcript'))
    .find(node => node.dataset?.firstUseAction === action);
  const wait = (until: () => boolean) => pumpWhile(() => !until(), screen.pump, { deadlineMs: 10_000, detail: screen.transcript });
  const press = async (action: string) => {
    await wait(() => !!button(action) && !button(action).disabled);
    screen.page().dispatchElementEvent(button(action), 'click');
    await screen.pump();
  };
  await wait(() => !!button('overview-show'));
  expect(screen.transcript()).toContain('Your task is saved.');
  expect(reads()).toEqual([]);
  const fetch = vi.spyOn(globalThis, 'fetch');
  try {
    const launched = vi.fn();
    configureActivatedCli(undefined, launched);
    await press('overview-show');
    await wait(() => screen.transcript().includes(secretPreview));
    expect(reads().map(([target]) => target)).toEqual([workspace]);
    expect(launched).not.toHaveBeenCalled();
    configureActivatedCli();
    await press('choose-bug');
    await press('back');
    await press('choose-project');
    await wait(() => screen.transcript().includes(secretPreview) && chat.currentState().firstUse?.phase === 'connect');
    expect(screen.transcript()).toContain('Restricted Mode');
    expect(screen.transcript()).toContain('Start commands (package.json)');
    expect(screen.transcript()).toContain('npm start');
    expect(descendants(screen.page().elements.get('transcript')).some(node => node.textContent === scriptPreview)).toBe(true);
    expect(descendants(screen.page().elements.get('transcript')).some(node => node.textContent === secretPreview)).toBe(true);
    expect(reads().map(([target]) => target)).toEqual([workspace, workspace]);
    await press('back');
    await wait(() => screen.transcript().includes(secretPreview));
    expect(reads()).toHaveLength(2);

    const remote = folder(sibling, 'Network share', 2);
    host.overrides['vscode.workspace.workspaceFolders'] = [
      folder(workspace, 'w', 0), folder(sibling, 'Office files', 1), { ...remote, uri: { ...remote.uri, authority: 'remote' } },
    ];
    chat.refresh();
    // Selecting a different task while the picker is open makes that request stale.
    let finishPick: (value: unknown) => void = () => {};
    let pickItems: unknown[] = [];
    host.overrides['vscode.window.showQuickPick'] = (items: unknown[]) => {
      pickItems = items;
      return new Promise(resolve => { finishPick = resolve; });
    };
    await press('overview-show');
    await wait(() => pickItems.length === 2 && !button('choose-bug')?.disabled);
    await press('choose-bug');
    await wait(() => chat.currentState().firstUse?.taskKind === 'bug');
    finishPick(pickItems[1]);
    await screen.pump();
    expect(reads()).toHaveLength(2);
    expect(screen.transcript()).not.toContain(secretPreview);
    await press('back');

    connected = true;
    host.overrides['vscode.window.showQuickPick'] = async (items: unknown[]) => items[1];
    await press('choose-project');
    await wait(() => !!button('start-solo') && screen.transcript().includes('1 spreadsheet'));
    expect(screen.transcript()).toContain('Project overview · Office files');
    expect(screen.transcript()).not.toContain('No description or start commands found.');
    expect(screen.transcript()).toContain('The team will work in w.');
    expect(reads().map(([target]) => target)).toEqual([workspace, workspace, sibling]);
    expect(fetch).not.toHaveBeenCalled();
    expect(chat.currentState().agents).toEqual([]);
    for (const memento of [context.workspaceState, context.globalState]) {
      expect(JSON.stringify(memento.keys().map(key => memento.get(key)))).not.toMatch(/previewOnly|Office files/);
    }
    expect(JSON.stringify(screen.page().savedStates)).not.toMatch(/previewOnly|Office files/);
    expect(stored.get(FIRST_USE_RECORD_KEY)).toMatchObject({ step: 'start', text: FIRST_USE_SUGGESTIONS[0] });
    for (const tier of Object.values(DEFAULT_MODEL_TIERS)) {
      scripts.set(tier.unode, () => ({ text: 'Project task received.' }));
    }
    await press('start-solo');
    await wait(() => requests.some(request => latestUser(request) === FIRST_USE_SUGGESTIONS[0]));
    expect(JSON.stringify(requests)).not.toMatch(/previewOnly|Office files/);
  } finally {
    fetch.mockRestore();
    configureActivatedCli();
  }
}, 30_000);
