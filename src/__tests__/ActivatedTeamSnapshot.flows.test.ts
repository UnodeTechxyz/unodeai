import { beforeAll, expect, it, vi } from 'vitest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

import type { SessionManager } from '../session/SessionManager';
import { PersistenceManager, TeamLibraryFolderUnavailableError } from '../state/PersistenceManager';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { automaticSnapshotSlug } from '../state/TeamLibrary';
import { agent, context, flush, installActivatedExtension, pumpWhile, workspace } from './support/activatedHarness';
import { recordPanels } from './support/setupGuidePage';

const teamDir = join(workspace, '.unode');
const teamFile = join(teamDir, 'team.json');
const source = Buffer.from(JSON.stringify({ version: '1.0', members: [{
  ...agent('senior-dev', 'held', 'Held agent', 'fixture-model'),
  folderAccess: [{ path: 'missing-folder', permission: 'read' }],
}], mcpServers: [], workflows: [] }));
const incoming = agent('senior-dev', 'incoming', 'Incoming agent', 'fixture-model');
const snapshot = automaticSnapshotSlug(new Date('2026-01-01T00:00:00Z'));
const storage = new PersistenceManager(context as never, undefined, () => workspace, undefined, undefined,
  new RootScopedWorkspaceState(context.workspaceState as never, workspace));
const panels = recordPanels(host);

beforeAll(async () => {
  await mkdir(teamDir, { recursive: true });
  await writeFile(teamFile, source);
  for (const slug of ['incoming', snapshot]) {
    await storage.saveTeamToLibrary({ scope: 'workspace', slug }, 'Incoming team', [incoming], undefined, { document: undefined });
  }
});

installActivatedExtension(host, () => {}, { agents: 'stored' });

type Pick = { action?: string; ref?: { slug: string }; preset?: { teamLabel: string } };

function chooseTeam(...choices: Array<(items: Pick[]) => Pick | undefined>) {
  host.overrides['vscode.window.createQuickPick'] = () => {
    let accept: () => void;
    let hide: () => void;
    return {
      items: [] as Pick[], selectedItems: [] as Pick[],
      onDidAccept(callback: () => void) { accept = callback; },
      onDidHide(callback: () => void) { hide = callback; },
      onDidTriggerItemButton() {}, hide() {}, dispose() {},
      show() {
        const selection = choices.shift()?.(this.items);
        if (!selection) { hide(); return; }
        this.selectedItems = [selection];
        accept();
      },
    };
  };
}

const savedTeam = (items: Pick[]) => items.find(item => item.ref?.slug === 'incoming');
const sessions = () => (host.views.get('unode.teamPanel') as { sessionManager: SessionManager }).sessionManager;

it.each(['Load team', 'Restore a previous team', 'Replace with a preset', 'Marketplace New team'])('preserves the outgoing team on folder-limit refusal from %s', async entry => {
  const before = sessions().getAll();
  expect(before.map(session => session.config)).toMatchObject([{
    id: 'held', folderAccess: [], importedTeamMember: { folderLimit: expect.any(Array), folderScopeUnavailable: true },
  }]);
  const persisted = storage.loadAgents();
  const library = await storage.listSavedTeams();
  const noticeStart = host.warnings.length;
  const confirmations = ['Replace current team', 'Replace'];
  const warning = host.overrides['vscode.window.showWarningMessage'];
  host.overrides['vscode.window.showWarningMessage'] = async (message: string, ...options: unknown[]) =>
    confirmations.find(choice => options.includes(choice)) ?? (warning as (text: string) => Promise<unknown>)(message);
  try {
    if (entry === 'Marketplace New team') {
      await host.commands.get('unode.openMarketplace')!('agents');
      const panel = panels.findLast(panel => panel.viewType === 'unodeMarketplace')!;
      await pumpWhile(() => !panel.webview.html.includes('senior-dev'), flush);
      panel.receive?.({ command: 'install', action: { kind: 'agent', entryId: 'senior-dev', target: 'new-team' } });
      await pumpWhile(() => !panel.posted.some(message => (message as { command?: string }).command === 'installResult'), flush);
      expect(panel.posted).toContainEqual(expect.objectContaining({ command: 'installResult', ok: false }));
    } else if (entry === 'Replace with a preset') {
      chooseTeam(items => items.find(item => item.preset?.teamLabel === 'Hardware Procurement'));
      const pending = host.commands.get('unode.createTeamPreset')!();
      const form = () => panels.findLast(panel => panel.viewType === 'unode.teamConnections');
      await pumpWhile(() => !form()?.receive, flush);
      form()!.receive!({ command: 'save', plan: { connectionId: 'openai', roleConnections: [] } });
      expect(await pending).toEqual([]);
    } else {
      if (entry === 'Load team') chooseTeam(savedTeam);
      else chooseTeam(items => items.find(item => item.action === 'restore'), items => items.find(item => item.ref?.slug === snapshot));
      expect(await host.commands.get('unode.openSavedTeam')!()).toEqual([]);
    }
    expect(sessions().getAll()).toEqual(before);
    expect(sessions().get('held')).toBe(before[0]);
    expect(storage.loadAgents()).toEqual(persisted);
    expect(await readFile(teamFile)).toEqual(source);
    expect(await storage.listSavedTeams()).toEqual(library);
    expect(host.warnings.slice(noticeStart)).toEqual([
      'Before switching, give Held agent an available folder in Agent Builder → Folder Access or remove that agent. The team file’s limits leave it no folders.',
    ]);
  } finally {
    host.overrides['vscode.window.showWarningMessage'] = warning;
  }
});

it('continues Load team after an unexpected snapshot error even when its text matches the refusal', async () => {
  const text = new TeamLibraryFolderUnavailableError('Held agent').message;
  const failure = vi.spyOn(PersistenceManager.prototype, 'saveTeamToLibrary').mockRejectedValueOnce(new Error(text));
  const noticeStart = host.warnings.length;
  try {
    chooseTeam(savedTeam);
    expect(await host.commands.get('unode.openSavedTeam')!()).toMatchObject([{ id: 'incoming' }]);
    expect(failure).toHaveBeenCalledOnce();
    expect(sessions().getAll().map(session => session.id)).toEqual(['incoming']);
    expect(storage.loadAgents().map(member => member.id)).toEqual(['incoming']);
    expect(JSON.parse(await readFile(teamFile, 'utf8')).members).toMatchObject([{ id: 'incoming' }]);
    expect(host.warnings.slice(noticeStart)).toEqual(['The current team couldn’t be saved for undo. Switching will continue.']);
  } finally {
    failure.mockRestore();
  }
});
