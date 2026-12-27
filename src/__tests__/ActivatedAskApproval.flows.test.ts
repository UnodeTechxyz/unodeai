import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { expect, it, vi } from 'vitest';
import { PersistenceManager } from '../state/PersistenceManager';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { allowActivatedFixtureCommand } from './support/activatedCliIsolation';
import { recordPanels } from './support/setupGuidePage';
import {
  agent, base, chatScreen, context, installActivatedExtension, lastToolResult, pumpWhile, replies, requests, scripts, workspace,
} from './support/activatedHarness';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.mock('../host/postWriteDiagnosticsSettle', () => ({ POST_WRITE_DIAGNOSTICS_SETTLE_MS: 0 }));

const worker = 'ask-approval-worker';
const dev = { ...agent('senior-dev', 'dev', 'Dev', worker), autonomyMode: 'review' as const };
let ui: Parameters<Parameters<typeof installActivatedExtension>[1]>[0];
installActivatedExtension(host, ready => { ui = ready; }, { agents: [dev] });

it('asks until the person chooses, then runs a file write and project test and still asks about an unreadable command', async () => {
  const state = new RootScopedWorkspaceState(context.workspaceState as never, workspace);
  const choice = Promise.withResolvers<string>();
  const notices: string[] = [];
  const noticeButtons: string[] = [];
  host.overrides['vscode.window.showInformationMessage'] = async (message: string, ...buttons: string[]) => {
    if (!message.startsWith('With the new Ask for approval rules')) return undefined;
    notices.push(message);
    noticeButtons.push(...buttons);
    return choice.promise;
  };
  fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ name: 'ask-fixture', scripts: { test: 'node test.cjs' } }));
  fs.writeFileSync(path.join(workspace, 'test.cjs'), "console.log('fixture test passed');\n");
  allowActivatedFixtureCommand('npm test', workspace);
  const { screen, chatProvider } = ui;
  const cards = vi.spyOn(chatProvider, 'openApproval');
  const decline = async () => {
    await pumpWhile(() => chatProvider.approvals.list().length === 0, screen.pump);
    const [card] = chatProvider.approvals.list();
    chatProvider.approvals.resolve(card.id, { action: 'deny' }, 'fixture-user');
    return card;
  };
  try {
    let step = 0;
    scripts.set(worker, () => step++ === 0 ? { calls: [{ name: 'run_command', args: { command: 'npm test' } }] }
      : { text: 'Before choice finished.' });
    await screen.select('dev');
    await screen.send('Run the local project test.');
    expect(await decline()).toMatchObject({ command: 'npm test' });
    await pumpWhile(() => !replies('dev').includes('Before choice finished.'), screen.pump);
    expect(notices).toEqual([expect.stringMatching(/project edits, tests, builds, lint and verified deletes/)]);
    expect(notices[0]).toMatch(/You can keep reviewing every change in all your projects\.$/);
    expect(noticeButtons).toEqual(['Keep reviewing every change', 'Use new approval rules']);
    expect(state.get('unode.approvalReview.askMigration.v1')).toBeUndefined();
    choice.resolve('Use new approval rules');
    await pumpWhile(() => state.get('unode.approvalReview.askMigration.v1') !== 'updated', screen.pump);
    expect(state.get('unode.approvalReview.askMigration.v1')).toBe('updated');
    const menuRows = () => (screen.page().elements.get('autonomyMenu') as any).children.map((button: any) => ({
      mode: button.dataset.mode,
      label: button.children[0]?.textContent ?? button.textContent,
      description: button.children[1]?.textContent,
    }));
    await pumpWhile(() => !menuRows().some(row => row.description?.startsWith('Project edits, tests')), screen.pump);
    expect(menuRows()).toContainEqual({ mode: 'review', label: 'Ask for approval',
      description: 'Project edits, tests and verified deletes can run. You decide when more access or approval is needed.' });
    const evidence = process.env.UNODE_C2_PICTURE_DATA;
    if (evidence) fs.writeFileSync(evidence, JSON.stringify({ notice: notices[0], buttons: noticeButtons, menu: menuRows() }, null, 2));
    cards.mockClear();

    const calls = [
      { name: 'write_file', args: { path: 'new.txt', content: 'written by the fixture agent' } },
      { name: 'run_command', args: { command: 'npm test' } },
      { name: 'run_command', args: { command: 'echo start | echo finish' } },
    ];
    const results: string[] = [];
    step = 0;
    scripts.set(worker, request => {
      if (step > 0) results.push(lastToolResult(request) ?? '');
      const next = calls[step++];
      return next ? { calls: [next] } : { text: 'After choice finished.' };
    });
    const start = requests.length;
    await screen.send('Write the local fixture, run the test and try the piped command.');
    const opaque = await decline();
    expect(opaque.command).toBe('echo start | echo finish');
    expect(JSON.stringify(opaque)).toContain('UnodeAi could not read this command');
    await pumpWhile(() => !replies('dev').includes('After choice finished.'), screen.pump);
    expect(cards).toHaveBeenCalledTimes(1);
    expect(requests.slice(start).every(request => request.model === worker)).toBe(true);
    expect(results[1]).toContain('fixture test passed');
    expect(fs.readFileSync(path.join(workspace, 'new.txt'), 'utf8')).toBe('written by the fixture agent');
  } finally {
    choice.resolve('Use new approval rules');
    cards.mockRestore();
  }
}, 60_000);

const migrationKey = 'unode.approvalReview.askMigration.v1';
const quickPick = 'vscode.window.showQuickPick';
const createQuickPick = 'vscode.window.createQuickPick';

function selectAskMigrationInSecurity() {
  type Row = { label: string };
  const migration = 'Review changes to Ask for approval';
  host.overrides[quickPick] = async (rows: Row[]) => rows.find(row => ['This project', migration].includes(row.label));
  host.overrides[createQuickPick] = () => {
    const disposable = () => ({ dispose() {} });
    let accept: (() => void) | undefined;
    const picker = {
      selectedItems: [] as Row[],
      onDidAccept: (listener: () => void) => { accept = listener; return disposable(); },
      onDidHide: disposable,
      show() {},
      dispose() {},
      set items(rows: Row[]) {
        const row = rows.find(candidate => candidate.label === migration);
        if (!row || picker.selectedItems.length || !accept) return;
        picker.selectedItems = [row];
        queueMicrotask(accept);
      },
    };
    return picker;
  };
}

async function askProjectWindows(roots: readonly string[], savedRoster = true) {
  const previousRoot = host.overrides['vscode.workspace.workspaceFolders'];
  const state = (root: string) => new RootScopedWorkspaceState(context.workspaceState as never, root);
  for (const root of roots) {
    if (savedRoster) {
      fs.mkdirSync(root, { recursive: true });
      await new PersistenceManager(context as never, undefined, () => root, undefined, undefined, state(root)).saveAgents([dev]);
    } else {
      const team = path.join(root, '.unode');
      fs.mkdirSync(team, { recursive: true });
      fs.writeFileSync(path.join(team, 'team.json'), JSON.stringify({ version: '1.0', members: [dev], mcpServers: [], workflows: [] }));
    }
  }
  let extension = await import('../extension');
  const close = async () => {
    await extension.deactivate();
    for (const sub of context.subscriptions.splice(0)) sub.dispose();
  };
  const open = async (root: string) => {
    await close();
    host.overrides['vscode.workspace.workspaceFolders'] = [{ uri: vscode.Uri.file(root), index: 0, name: path.basename(root) }];
    vi.resetModules();
    extension = await import('../extension');
    await extension.activate(context as never);
    const chat = host.views.get('unode.chat') as Parameters<typeof chatScreen>[0];
    const screen = chatScreen(chat);
    await screen.pump();
    await screen.select('dev');
    return { screen, chat };
  };
  return { open, state, dispose: async () => {
    await close();
    host.overrides['vscode.workspace.workspaceFolders'] = previousRoot;
  } };
}

it('C2 F3 preserves global Ask in a new project until consent and reuses the choice for later new projects', async () => {
  const previousNotice = host.overrides['vscode.window.showInformationMessage'];
  const previousPick = host.overrides[quickPick];
  const previousCreatePick = host.overrides[createQuickPick];
  const previousPanel = host.overrides['vscode.window.createWebviewPanel'];
  const panels = recordPanels(host);
  const first = path.join(base, 'first-ask-project');
  const second = path.join(base, 'second-ask-project');
  const { open, state, dispose } = await askProjectWindows([first, second], false);
  let answer: string | undefined;
  const notices: string[] = [];
  host.overrides['vscode.window.showInformationMessage'] = async (message: string) => {
    if (!message.startsWith('With the new Ask for approval rules')) return undefined;
    notices.push(message);
    return answer;
  };
  await vscode.workspace.getConfiguration('unode').update('autonomy', 'review', vscode.ConfigurationTarget.Global);
  await context.globalState.update(migrationKey, undefined);
  try {
    const send = async (active: Awaited<ReturnType<typeof open>>, label: string) => {
      const reply = 'Ready: ' + label;
      scripts.set(worker, () => ({ text: reply }));
      await active.screen.send(label);
      await pumpWhile(() => !active.chat.loadHistory('dev').some(entry => entry.text === reply), active.screen.pump);
    };
    const choices = [
      { root: first, label: 'First request', noticeCount: 1, updated: false },
      { root: first, label: 'After reload', noticeCount: 1, updated: false },
      { root: second, label: 'Another project', noticeCount: 2, updated: true },
    ];
    for (const { root, label, noticeCount, updated } of choices) {
      const active = await open(root);
      expect(state(root).get(migrationKey)).toBe(updated ? 'updated' : undefined);
      await send(active, label);
      expect(notices).toHaveLength(noticeCount);
      if (label !== 'After reload') continue;
      expect(context.globalState.get(migrationKey)).toBeUndefined();
      answer = 'Use new approval rules';
      selectAskMigrationInSecurity();
      await host.commands.get('unode.showSecurity')!();
      const security = panels.find(panel => panel.viewType === 'unode.security');
      expect(security?.receive).toBeDefined();
      security?.receive?.({ command: 'pickCodexReviewer' });
      await pumpWhile(() => context.globalState.get(migrationKey) !== 'updated', active.screen.pump);
      expect(state(root).get(migrationKey)).toBe('updated');
      expect(notices).toHaveLength(2);
    }
  } finally {
    await dispose();
    host.overrides['vscode.window.showInformationMessage'] = previousNotice;
    host.overrides[quickPick] = previousPick;
    host.overrides[createQuickPick] = previousCreatePick;
    host.overrides['vscode.window.createWebviewPanel'] = previousPanel;
    await vscode.workspace.getConfiguration('unode').update('autonomy', undefined, vscode.ConfigurationTarget.Global);
  }
}, 90_000);

it.each([
  { commandBeforeKeep: undefined, commandBeforeUse: undefined, locked: false },
  { commandBeforeKeep: undefined, commandBeforeUse: 'allowlist', locked: false },
  { commandBeforeKeep: 'none', commandBeforeUse: undefined, locked: false },
  { commandBeforeKeep: 'ask', commandBeforeUse: undefined, locked: false },
  { commandBeforeKeep: undefined, commandBeforeUse: undefined, locked: true },
] as const)('C2 N1 remembers Keep across projects and reloads ($commandBeforeKeep to $commandBeforeUse, locked=$locked)', async ({
  commandBeforeKeep, commandBeforeUse, locked,
}) => {
  const notice = 'vscode.window.showInformationMessage';
  const panel = 'vscode.window.createWebviewPanel';
  const configuration = 'vscode.workspace.getConfiguration';
  const previousConfiguration = host.overrides[configuration];
  const overrideKeys = [notice, quickPick, createQuickPick, panel, configuration];
  const savedOverrides = overrideKeys.map(key => host.overrides[key]);
  const panels = recordPanels(host);
  const suffix = [commandBeforeKeep, commandBeforeUse, locked].join('-');
  const first = path.join(base, 'keep-first-' + suffix);
  const second = path.join(base, 'keep-second-' + suffix);
  const { open, state, dispose } = await askProjectWindows([first, second]);
  const global = vscode.ConfigurationTarget.Global;
  const config = () => vscode.workspace.getConfiguration('unode');
  const notices: string[] = [];
  const information: string[] = [];
  let answer = 'Keep reviewing every change';
  host.overrides[notice] = async (message: string) => {
    if (!message.startsWith('With the new Ask for approval rules')) {
      information.push(message);
      return undefined;
    }
    notices.push(message);
    return answer;
  };
  selectAskMigrationInSecurity();
  await context.globalState.update(migrationKey, undefined);
  await config().update('autonomy', 'review', global);
  await config().update('commandApproval', commandBeforeKeep, global);
  try {
    const firstWindow = await open(first);
    scripts.set(worker, () => ({ text: 'First project ready.' }));
    await firstWindow.screen.send('Start the first project.');
    await pumpWhile(() => state(first).get(migrationKey) !== 'review', firstWindow.screen.pump);
    expect(notices).toHaveLength(1);
    expect(config().inspect('commandApproval')?.globalValue).toBe(commandBeforeKeep === 'none' ? 'none' : 'ask');
    expect(config().inspect('writeApproval')?.globalValue).toBe('ask');

    const checkWrite = async (active: Awaited<ReturnType<typeof open>>, leaf: string, needsReview: boolean) => {
      const done = 'Finished ' + leaf;
      let step = 0;
      let result: string | undefined;
      scripts.set(worker, request => {
        if (step++ === 0) return { calls: [{ name: 'write_file', args: { path: leaf, content: 'fixture' } }] };
        result = lastToolResult(request);
        return { text: done };
      });
      await active.screen.send('Write ' + leaf);
      if (needsReview) {
        await pumpWhile(() => step < 2 && active.chat.approvals.list().length === 0, active.screen.pump,
          { detail: () => JSON.stringify({ step, leaf, history: active.chat.loadHistory('dev') }) });
        const [card] = active.chat.approvals.list();
        expect(card, result).toMatchObject({ kind: 'write' });
        active.chat.approvals.resolve(card.id, { action: 'deny' }, 'fixture-user');
      }
      await pumpWhile(() => !active.chat.loadHistory('dev').some(entry => entry.text === done), active.screen.pump);
      expect(fs.existsSync(path.join(second, leaf))).toBe(!needsReview);
      expect(active.chat.approvals.list()).toHaveLength(0);
    };
    for (const leaf of ['new-project.txt', 'after-reload.txt']) {
      const active = await open(second);
      await checkWrite(active, leaf, true);
      expect(notices).toHaveLength(1);
      expect(state(second).get(migrationKey)).toBeUndefined();
    }

    const active = await open(second);
    // A later manual change must win over the old Keep snapshot.
    if (commandBeforeUse) await config().update('commandApproval', commandBeforeUse, global);
    if (locked) {
      const readConfiguration = previousConfiguration as typeof vscode.workspace.getConfiguration;
      host.overrides[configuration] = (section?: string) => {
        const settings = readConfiguration(section);
        return { ...settings, update: async (key: string, value: unknown, target: vscode.ConfigurationTarget) => {
          if (section === 'unode' && key === 'commandApproval') throw new Error('The editor manages this setting.');
          await settings.update(key, value, target);
        } };
      };
    }
    answer = 'Use new approval rules';
    await host.commands.get('unode.showSecurity')!();
    const security = panels.filter(row => row.viewType === 'unode.security').at(-1);
    expect(security?.receive).toBeDefined();
    security?.receive?.({ command: 'pickCodexReviewer' });
    await pumpWhile(() => state(second).get(migrationKey) !== 'updated', active.screen.pump);
    expect(notices).toHaveLength(2);
    expect(config().inspect('commandApproval')?.globalValue).toBe(locked ? 'ask' : commandBeforeUse ?? commandBeforeKeep);
    expect(config().inspect('writeApproval')?.globalValue).toBeUndefined();
    expect(context.globalState.get(migrationKey)).toBe('updated');
    if (commandBeforeKeep === 'ask' || locked) expect(information).toContainEqual(expect.stringContaining('command approval in User Settings'));
    await checkWrite(active, 'after-use.txt', false);
    if (!commandBeforeKeep && !commandBeforeUse && !locked) {
      fs.writeFileSync(path.join(second, 'package.json'), JSON.stringify({ name: 'ask-fixture', scripts: { test: 'node test.cjs' } }));
      fs.writeFileSync(path.join(second, 'test.cjs'), "console.log('updated fixture ran');\n");
      allowActivatedFixtureCommand('npm test', second);
      let step = 0;
      let result: string | undefined;
      scripts.set(worker, request => {
        if (step++ === 0) return { calls: [{ name: 'run_command', args: { command: 'npm test' } }] };
        result = lastToolResult(request);
        return { text: 'Updated check finished.' };
      });
      await active.screen.send('Run the local fixture test.');
      await pumpWhile(() => result === undefined && active.chat.approvals.list().length === 0, active.screen.pump);
      expect(active.chat.approvals.list()).toHaveLength(0);
      expect(result).toContain('updated fixture ran');
    }
  } finally {
    await dispose();
    overrideKeys.forEach((key, index) => { host.overrides[key] = savedOverrides[index]; });
    await context.globalState.update(migrationKey, undefined);
    await config().update('autonomy', undefined, global);
    await config().update('commandApproval', undefined, global);
    await config().update('writeApproval', undefined, global);
  }
}, 90_000);
