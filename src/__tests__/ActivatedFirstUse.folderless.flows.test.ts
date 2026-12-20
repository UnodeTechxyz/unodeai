import { expect, it, vi } from 'vitest';
import { FIRST_USE_SUGGESTIONS } from '../firstUse/FirstUseController';
import { FIRST_USE_RECORD_KEY } from '../firstUse/firstUseRecord';
import { context, pumpWhile, requests } from './support/activatedHarness';
import { firstUseWorkspaceFlow } from './support/firstUseWorkspaceFlow';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

const flow = firstUseWorkspaceFlow(host, true, 'Open a folder for this task.', 'Open Folder', 'workbench.action.files.openFolder');
const clipboard = vi.fn(async (_text: string) => {});
host.overrides['vscode.env.clipboard.writeText'] = clipboard;

it('opens the folder picker and keeps the first task in the empty window until a folder is opened', async () => {
  const { workbench, sidebar, panel, teamReveals } = await flow.open();
  panel.setVisible(true);
  await flow.checkCli(workbench);
  await flow.press(workbench, 'connect', 'unode');
  await pumpWhile(() => flow.state().firstUse?.phase !== 'task', workbench.pump, { deadlineMs: 10_000 });
  expect(flow.state().firstUse?.error).toBeUndefined();
  flow.assertCard(workbench);
  panel.setVisible(false);
  await sidebar.pump();
  flow.assertCard(sidebar);

  await flow.chooseTask(sidebar);
  await pumpWhile(() => flow.state().firstUse?.phase !== 'start', sidebar.pump, { deadlineMs: 10_000 });
  for (const screen of [workbench, sidebar]) {
    panel.setVisible(screen === workbench);
    await screen.pump();
    flow.assertCard(screen);
    expect(screen.transcript()).toContain(FIRST_USE_SUGGESTIONS[0]);
  }
  expect(flow.state().firstUse).toMatchObject({
    teamBlocked: 'Open a folder for this task.', soloBlocked: 'Open a folder for this task.',
  });
  expect(flow.state().firstUse?.overview).toBeUndefined();
  expect(sidebar.transcript()).not.toContain('Show project overview');
  const section = sidebar.page().elements.get('transcript')!.firstChild as { children: Array<{ className: string; children: any[] }> };
  const copy = section.children.find(node => node.className.includes('fu-workspace'))?.children
    .find(node => node.textContent === 'Copy task');
  expect(copy).toBeDefined();
  sidebar.page().dispatchElementEvent(copy, 'click');
  await pumpWhile(() => !sidebar.transcript().includes('Task copied.'), sidebar.pump, { deadlineMs: 10_000 });
  expect(clipboard).toHaveBeenCalledExactlyOnceWith(FIRST_USE_SUGGESTIONS[0]);
  expect(flow.state().firstUse).toMatchObject({ phase: 'start', text: FIRST_USE_SUGGESTIONS[0] });
  expect(flow.state().agents).toEqual([]);
  expect(requests).toEqual([]);
  expect(context.workspaceState.keys().some(key => key.endsWith(FIRST_USE_RECORD_KEY))).toBe(false);
  expect(context.workspaceState.keys().some(key => key.endsWith('unode.workbench.sidebarOffered'))).toBe(false);
  expect(context.globalState.keys().some(key => key.startsWith('unode.workbench.sidebarOffered'))).toBe(false);
  panel.dispose();
  sidebar.setVisible(false);
  await host.commands.get('unode.openWorkbench')!();
  expect(teamReveals(), 'the empty window offers Team only once').toHaveLength(1);
}, 30_000);
