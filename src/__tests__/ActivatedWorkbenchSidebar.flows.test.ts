import { afterEach, expect, it, vi } from 'vitest';
import { join, sep } from 'node:path';
import type { WebviewPanel, WebviewPanelSerializer } from 'vscode';
import { FIRST_USE_REVEAL_HANDLED_KEY } from '../firstUse/installCohort';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { workspaceRootIdentity } from '../state/WorkspaceRootIdentity';
import { ChatViewProvider } from '../views/ChatViewProvider';
import { base, chatScreen, context, installActivatedExtension, memento, requests, sibling, workspace } from './support/activatedHarness';
import { recordPanels, type RecordedPanel } from './support/setupGuidePage';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
// The folder-sharing cases activate two successive windows and restore their Workbench panels.
vi.setConfig({ testTimeout: 60_000 });

const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
const sidebarKey = 'unode.workbench.sidebarOffered';
const visibilityKey = 'unode.workbench.sidebarWasVisible';
const profileKey = (folder: string) => `${sidebarKey}.${workspaceRootIdentity(folder)}`;
await context.globalState.update(FIRST_USE_REVEAL_HANDLED_KEY, true);
await state.update(sidebarKey, true);
await context.workspaceState.update(visibilityKey, false);

const panels = recordPanels(host);
let serializer: WebviewPanelSerializer;
host.overrides['vscode.window.registerWebviewPanelSerializer'] = (viewType: string, entry: WebviewPanelSerializer) => {
  if (viewType === ChatViewProvider.workbenchViewType) serializer = entry;
  return { dispose() {} };
};

const showTeam = vi.fn(async (_options: unknown) => {});
host.overrides['vscode.commands.executeCommand'] = async (name: string, ...args: unknown[]) => {
  if (name === 'unode.teamPanel.focus') await showTeam(args[0]);
};

let chat: ChatViewProvider;
let screen: ReturnType<typeof chatScreen>;
installActivatedExtension(host, (ready) => { chat = ready.chatProvider; screen = ready.screen; }, { sidebarInitiallyVisible: false });
const closeInitialWindow = () => { for (const sub of context.subscriptions.splice(0)) sub.dispose(); };
afterEach(closeInitialWindow);

it('opens Team only on the first visible Workbench in an upgraded workspace with a team', async () => {
  expect(chat.currentState().agents.map(agent => agent.id)).toEqual(expect.arrayContaining(['pm', 'dev']));
  expect(panels).toHaveLength(0);
  expect(showTeam).not.toHaveBeenCalled();
  const createPanel = host.overrides['vscode.window.createWebviewPanel'] as (...args: unknown[]) => RecordedPanel;
  const restored = createPanel(ChatViewProvider.workbenchViewType, 'UnodeAi Workbench', undefined);
  restored.setVisible(false);
  await serializer.deserializeWebviewPanel(restored as unknown as WebviewPanel, undefined);
  expect(showTeam).not.toHaveBeenCalled();

  restored.setVisible(true);
  expect(showTeam, 'a previous window already offered the sidebar').not.toHaveBeenCalled();
  expect(context.globalState.get(profileKey(workspace))).toBe(true);
  restored.dispose();

  // Return through the registered sidebar in the same window, with the live setting and an editor in front.
  const key = 'vscode.window.tabGroups.all';
  const previous = host.overrides[key];
  host.overrides[key] = [];
  const config = (host.overrides['vscode.workspace.getConfiguration'] as (section: string) => {
    update(key: string, value: unknown): Promise<void>;
  })('unode');
  const before = panels.length;
  try {
    await config.update('workbench.autoOpen', false);
    screen.setVisible(true);
    expect(panels).toHaveLength(before);
    screen.setVisible(false);
    await config.update('workbench.autoOpen', true);
    screen.setVisible(true);
    expect(panels).toHaveLength(before + 1);
    panels.at(-1)!.setVisible(false);
    screen.setVisible(false);
    screen.setVisible(true);
    expect(panels).toHaveLength(before + 1);
    expect(panels.at(-1)!.reveals).toEqual([]);
    panels.at(-1)!.dispose();
    screen.setVisible(false);

    // Either view can keep the container visible when the other views are collapsed.
    for (const id of ['unode.teamPanel', 'unode.activityPanel']) {
      const view = host.views.get(id) as Parameters<typeof chatScreen>[0];
      const firstPanel = panels.length;
      const resolved = chatScreen(view, { visible: true });
      expect(panels, id).toHaveLength(firstPanel + 1);
      panels.at(-1)!.dispose();
      resolved.setVisible(false);
      resolved.setVisible(true);
      expect(panels, id).toHaveLength(firstPanel + 2);
      panels.at(-1)!.dispose();
      resolved.setVisible(false);
    }
  } finally {
    if (panels.length > before) panels.at(-1)!.dispose();
    await config.update('workbench.autoOpen', undefined);
    if (previous === undefined) delete host.overrides[key];
    else host.overrides[key] = previous;
  }
  expect(requests).toEqual([]);
});

it.each([
  { folder: workspace, savedFirst: false },
  { folder: sibling, savedFirst: true },
])('Same folder and workspace file share one offer (saved first: $savedFirst)', async ({ folder, savedFirst }) => {
  closeInitialWindow();
  const { activate } = await import('../extension');
  const foldersBefore = host.overrides['vscode.workspace.workspaceFolders'];
  const setFolder = (root: string) => {
    host.overrides['vscode.workspace.workspaceFolders'] = [
      { uri: { fsPath: root, scheme: 'file', path: root, toString: () => `file://${root}` }, name: 'project', index: 0 },
    ];
  };
  const openWindow = async (root: string, saved: boolean, first: boolean) => {
    setFolder(root);
    const file = join(base, 'project.code-workspace');
    host.overrides['vscode.workspace.workspaceFile'] = saved ? { fsPath: file, scheme: 'file' } : undefined;
    const subscriptions: typeof context.subscriptions = [];
    const workspaceState = memento();
    const before = showTeam.mock.calls.length;
    try {
      await activate({ ...context, workspaceState, subscriptions } as never);
      if (first) {
        const config = (host.overrides['vscode.workspace.getConfiguration'] as (section: string) => {
          update(key: string, value: unknown): Promise<void>;
        })('unode');
        await config.update('workbench.autoOpen', false);
        try {
          await host.commands.get('unode.openWorkbench')!();
          expect(showTeam).toHaveBeenCalledTimes(before);
          await host.commands.get('unode.showTeamPanel')!();
          expect(showTeam).toHaveBeenLastCalledWith(undefined);
          panels.at(-1)?.dispose();
        } finally {
          await config.update('workbench.autoOpen', undefined);
        }
      }
      const beforeOffer = showTeam.mock.calls.length;
      let finishShowingTeam: (() => void) | undefined;
      if (first) showTeam.mockImplementationOnce(() => new Promise<void>(resolve => { finishShowingTeam = resolve; }));
      await host.commands.get('unode.openWorkbench')!();
      expect(showTeam, first ? 'the first opening offers Team' : 'the second opening shares the folder offer')
        .toHaveBeenCalledTimes(beforeOffer + (first ? 1 : 0));
      if (first) {
        expect(showTeam).toHaveBeenLastCalledWith({ preserveFocus: true });
        const workbench = panels.at(-1)!;
        expect(workbench.showOptions).toBe(-1);
        workbench.setVisible(false);
        workbench.dispose();
        finishShowingTeam?.();
        await Promise.resolve();
        expect(workbench.reveals).toEqual([]);
        expect(workbench.posted).not.toContainEqual({ command: 'focusFirstUse' });
        await host.commands.get('unode.openWorkbench')!();
        expect(showTeam).toHaveBeenCalledTimes(beforeOffer + 1);
      }
    } finally {
      panels.at(-1)?.dispose();
      for (const sub of subscriptions) sub.dispose();
    }
  };
  // Each window has its own workspace memento, but they share the same editor profile.
  await context.globalState.update(profileKey(folder), undefined);
  try {
    await openWindow(folder, savedFirst, true);
    await openWindow(folder + sep, !savedFirst, false);
    expect(requests).toEqual([]);
  } finally {
    host.overrides['vscode.workspace.workspaceFolders'] = foldersBefore;
    host.overrides['vscode.workspace.workspaceFile'] = undefined;
  }
});

it.each([true, undefined])('ignores a restored sidebar delivered after activation (saved visibility: %s)', async (savedVisibility) => {
  closeInitialWindow();
  const { activate } = await import('../extension');
  const subscriptions: typeof context.subscriptions = [];
  const workspaceState = memento();
  await workspaceState.update(visibilityKey, savedVisibility);
  const tabsKey = 'vscode.window.tabGroups.all';
  const previousTabs = host.overrides[tabsKey];
  const before = panels.length;
  host.overrides[tabsKey] = [];
  try {
    await activate({ ...context, workspaceState, subscriptions } as never);
    if (savedVisibility === true) await new Promise<void>(resolve => setTimeout(resolve, 1_250));
    else await new Promise<void>(resolve => setImmediate(resolve));
    const provider = host.views.get('unode.chat') as ChatViewProvider;
    const view = chatScreen(provider, { visible: true });
    expect(panels).toHaveLength(before);
    expect(workspaceState.get(visibilityKey)).toBe(true);
    view.setVisible(false);
    expect(workspaceState.get(visibilityKey)).toBe(false);
    view.setVisible(true);
    expect(panels).toHaveLength(before + 1);
  } finally {
    if (panels.length > before) panels.at(-1)?.dispose();
    if (previousTabs === undefined) delete host.overrides[tabsKey];
    else host.overrides[tabsKey] = previousTabs;
    for (const sub of subscriptions) sub.dispose();
  }
});
