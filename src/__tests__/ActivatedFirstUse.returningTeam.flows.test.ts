import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { FIRST_USE_REVEAL_HANDLED_KEY } from '../firstUse/installCohort';
import { PersistenceManager } from '../state/PersistenceManager';
import type { ChatViewProvider } from '../views/ChatViewProvider';
import { agent, context, installActivatedExtension, pumpWhile, requests, workspace, type chatScreen } from './support/activatedHarness';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

const library = new PersistenceManager(context as never, undefined, () => workspace);
const a = { scope: 'global', slug: 'a' } as const;
const b = { scope: 'global', slug: 'b' } as const;
const aSavedAt = '2026-11-12T00:00:00Z';
const noTeamPolicy = { document: undefined };
await context.globalState.update(FIRST_USE_REVEAL_HANDLED_KEY, true);
await library.saveTeamToLibrary(a, 'Team A', [agent('senior-dev', 'original', 'Original', 'fixture-a')], aSavedAt, noTeamPolicy);
await library.saveTeamToLibrary(b, 'Team B', [agent('senior-dev', 'other', 'Other', 'fixture-b')], '2026-11-11T00:00:00Z', noTeamPolicy);

let screen: ReturnType<typeof chatScreen>;
let chatProvider: ChatViewProvider;
installActivatedExtension(host, ready => { ({ screen, chatProvider } = ready); }, { agents: [] });

it('refreshes the saved-team offer after an edit or deletion and only loads the team chosen again', async () => {
  const state = () => chatProvider.currentState();
  const descendants = (node: any): any[] => (node?.children ?? []).flatMap((child: any) => [child, ...descendants(child)]);
  const loadButton = () => descendants(screen.page().elements.get('transcript'))
    .find(node => node.dataset?.firstUseAction === 'load-team');
  const clickLoad = async () => {
    expect(loadButton()).toBeDefined();
    screen.page().dispatchElementEvent(loadButton(), 'click');
    await screen.pump();
  };
  const listed = await library.listSavedTeams({ includeSourceVersion: true });
  expect(listed, host.warnings.join('\n')).toMatchObject([{ label: 'Team A' }, { label: 'Team B' }]);
  await pumpWhile(() => !loadButton(), screen.pump, { detail: () => JSON.stringify({ firstUse: state().firstUse, warnings: host.warnings }) });
  expect(loadButton().textContent).toBe('Load your team: Team A');
  const original = state().firstUse!.returning!;
  // Change the roster bytes while keeping the title, timestamp and member count.
  await library.saveTeamToLibrary(a, 'Team A', [agent('senior-dev', 'edited', 'Edited', 'fixture-a')], aSavedAt, noTeamPolicy);
  await clickLoad();
  await pumpWhile(() => state().firstUse?.returning?.id === original.id, screen.pump);
  expect(state().agents).toEqual([]);
  expect(screen.transcript()).toContain('That saved team changed. Choose it again.');
  expect(loadButton().textContent).toBe('Load your team: Team A');

  unlinkSync(join(context.globalStorageUri.fsPath, 'teams', 'a.json'));
  await clickLoad();
  await pumpWhile(() => state().firstUse?.returning?.label !== 'Load your team: Team B', screen.pump);
  expect(state().agents).toEqual([]);
  expect(screen.transcript()).toContain('That saved team changed. Choose it again.');
  await clickLoad();
  await pumpWhile(() => state().agents.length !== 1, screen.pump);
  expect(state().agents.map(member => member.id)).toEqual(['other']);
  expect(requests).toEqual([]);
}, 60_000);
