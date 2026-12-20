import { expect, it, vi } from 'vitest';
import type { WebviewPanel, WebviewPanelSerializer } from 'vscode';
import { FIRST_USE_REVEAL_HANDLED_KEY } from '../firstUse/installCohort';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { ChatViewProvider } from '../views/ChatViewProvider';
import { context, installActivatedExtension, requests, workspace } from './support/activatedHarness';
import { recordPanels, type RecordedPanel } from './support/setupGuidePage';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
const sidebarKey = 'unode.workbench.sidebarOffered';
await context.globalState.update(FIRST_USE_REVEAL_HANDLED_KEY, true);
await state.update(sidebarKey, true);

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
installActivatedExtension(host, ({ chatProvider }) => { chat = chatProvider; }, { sidebarInitiallyVisible: false });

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
  restored.setVisible(false);
  await state.update(sidebarKey, undefined);

  let finishShowingTeam!: () => void;
  showTeam.mockImplementationOnce(() => new Promise<void>(resolve => { finishShowingTeam = resolve; }));
  restored.setVisible(true);
  expect(showTeam).toHaveBeenCalledExactlyOnceWith({ preserveFocus: true });
  expect(state.get(sidebarKey)).toBe(true);
  restored.setVisible(false);
  restored.dispose();
  finishShowingTeam();
  await Promise.resolve();
  expect(restored.reveals).toEqual([]);
  expect(restored.posted).not.toContainEqual({ command: 'focusFirstUse' });

  // The person switched to Explorer while Team was opening and later opened a new Workbench.
  await host.commands.get('unode.openWorkbench')!();
  expect(panels.at(-1)?.showOptions).toBe(-1);
  expect(showTeam, 'the sidebar is offered once').toHaveBeenCalledTimes(1);
  expect(requests).toEqual([]);
});
