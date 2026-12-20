import { expect, it, vi } from 'vitest';
import { FIRST_USE_SUGGESTIONS } from '../firstUse/FirstUseController';
import { FIRST_USE_RECORD_KEY } from '../firstUse/firstUseRecord';
import { context, pumpWhile, requests } from './support/activatedHarness';
import { firstUseWorkspaceFlow } from './support/firstUseWorkspaceFlow';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

const flow = firstUseWorkspaceFlow(host, true, 'Open a project folder', 'Open Folder', 'workbench.action.files.openFolder');

it('opens the folder picker and keeps the first task in the empty window until a folder is opened', async () => {
  const { workbench, sidebar, panel, teamReveals } = await flow.open();
  panel.setVisible(true);
  await flow.checkCli(workbench);
  await flow.press(workbench, 'connect', 'unode');
  await pumpWhile(() => flow.state().firstUse?.phase !== 'task', workbench.pump);
  expect(flow.state().firstUse?.error).toBeUndefined();
  flow.assertCard(workbench);
  panel.setVisible(false);
  await sidebar.pump();
  flow.assertCard(sidebar);

  await flow.chooseTask(sidebar);
  await pumpWhile(() => flow.state().firstUse?.phase !== 'start', sidebar.pump);
  for (const screen of [workbench, sidebar]) {
    panel.setVisible(screen === workbench);
    await screen.pump();
    flow.assertCard(screen);
    expect(screen.transcript()).toContain(FIRST_USE_SUGGESTIONS[0]);
  }
  for (const [screen, action] of [[workbench, 'start-team'], [sidebar, 'start-solo']] as const) {
    panel.setVisible(screen === workbench);
    await flow.press(screen, action);
    await pumpWhile(() => !flow.state().firstUse?.error, screen.pump);
    expect(screen.transcript()).toContain('Open a project folder first. The window reloads, so copy your task before you open it.');
    flow.assertCard(screen);
  }
  expect(flow.state().firstUse).toMatchObject({ phase: 'start', text: FIRST_USE_SUGGESTIONS[0] });
  expect(flow.state().agents).toEqual([]);
  expect(requests).toEqual([]);
  expect(context.workspaceState.keys().some(key => key.endsWith(FIRST_USE_RECORD_KEY))).toBe(false);
  expect(context.workspaceState.keys().some(key => key.endsWith('unode.workbench.sidebarOffered'))).toBe(false);
  expect(context.globalState.get('unode.workbench.sidebarOffered')).toBeUndefined();
  panel.dispose();
  sidebar.setVisible(false);
  await host.commands.get('unode.openWorkbench')!();
  expect(teamReveals(), 'the empty window offers Team only once').toHaveLength(1);
}, 60_000);
