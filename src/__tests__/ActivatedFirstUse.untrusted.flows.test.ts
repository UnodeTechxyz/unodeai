import { expect, it, vi } from 'vitest';
import { FIRST_USE_SUGGESTIONS } from '../firstUse/FirstUseController';
import { FIRST_USE_RECORD_KEY } from '../firstUse/firstUseRecord';
import { DEFAULT_MODEL_TIERS } from '../roles/RoleConfig';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { workspaceRootIdentity } from '../state/WorkspaceRootIdentity';
import { context, latestUser, pumpWhile, requests, scripts, workspace } from './support/activatedHarness';
import { firstUseWorkspaceFlow } from './support/firstUseWorkspaceFlow';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
await state.update(FIRST_USE_RECORD_KEY, { text: 'My saved goal', revision: 3 });
const flow = firstUseWorkspaceFlow(host, false, 'This folder is in Restricted Mode.', 'Manage Workspace Trust', 'workbench.trust.manage');

it('opens Workspace Trust, restores the goal and starts API chat in Restricted Mode', async () => {
  const { workbench, sidebar, panel, teamReveals } = await flow.open();
  expect(context.globalState.get(`unode.workbench.sidebarOffered.${workspaceRootIdentity(workspace)}`)).toBe(true);
  expect(teamReveals()).toEqual([]);
  await flow.checkCli(sidebar);
  panel.setVisible(true);
  await flow.press(workbench, 'connect', 'unode');
  await pumpWhile(() => flow.state().firstUse?.phase !== 'task', workbench.pump);
  expect(flow.state().firstUse?.text).toBe('My saved goal');
  flow.assertCard(workbench);

  await flow.chooseTask(workbench);
  await pumpWhile(() => flow.state().firstUse?.phase !== 'start', workbench.pump);
  flow.assertCard(workbench);
  panel.dispose();
  await sidebar.pump();
  flow.assertCard(sidebar);
  expect(state.get(FIRST_USE_RECORD_KEY)).toMatchObject({ step: 'start', text: FIRST_USE_SUGGESTIONS[0] });

  for (const tier of Object.values(DEFAULT_MODEL_TIERS)) {
    scripts.set(tier.unode, () => ({ text: 'I can discuss the project in Restricted Mode.' }));
  }
  await flow.press(sidebar, 'start-solo');
  await pumpWhile(() => !sidebar.transcript().includes('A reply was delivered.'), sidebar.pump);
  expect(requests.filter(request => latestUser(request).includes(FIRST_USE_SUGGESTIONS[0]))).toHaveLength(1);
  expect(host.overrides['vscode.workspace.isTrusted']).toBe(false);
}, 60_000);
