import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { expect, it, vi } from 'vitest';
import type { SerializedCheckpoints } from '../backend/Checkpoints';
import { RootScopedWorkspaceState } from '../state/RootScopedWorkspaceState';
import { chatScreen, context, installActivatedExtension, lastToolResult, pumpWhile, replies, scripts, workspace } from './support/activatedHarness';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.mock('../host/postWriteDiagnosticsSettle', () => ({ POST_WRITE_DIAGNOSTICS_SETTLE_MS: 0 }));

let screen: ReturnType<typeof chatScreen>;
let onFoldersChanged: () => void;
host.overrides['vscode.workspace.onDidChangeWorkspaceFolders'] = (callback: () => void) => {
  onFoldersChanged = callback;
  return { dispose() {} };
};
installActivatedExtension(host, ready => { screen = ready.screen; });

const key = 'roam.checkpoints';
function history() {
  return new RootScopedWorkspaceState(context.workspaceState as never, workspace).get<SerializedCheckpoints>(key);
}

/** The editor may close before the ordinary debounce becomes due. Hold only that timer. */
function holdDebounce() {
  const original = globalThis.setTimeout;
  const held: Array<ReturnType<typeof setTimeout>> = [];
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
    if (delay !== 1500) return original(callback, delay, ...args);
    const timer = original(() => {}, 30_000);
    timer.unref();
    held.push(timer);
    return timer;
  });
  return () => { spy.mockRestore(); held.forEach(timer => clearTimeout(timer)); };
}

it('saves an editing turn before the timer and does not save a clean turn', async () => {
  const release = holdDebounce();
  const update = vi.spyOn(context.workspaceState, 'update');
  try {
    await screen.select('dev');
    scripts.set('dev-model', request => lastToolResult(request) ? { text: 'The file is written.' }
      : { calls: [{ name: 'write_file', args: { path: 'editing-turn.txt', content: 'synthetic edit' } }] });
    await screen.send('Write the fixture file.');
    await pumpWhile(() => !replies('dev').includes('The file is written.'), screen.pump);
    expect(existsSync(join(workspace, 'editing-turn.txt'))).toBe(true);
    expect(history()?.items.map(entry => entry.path) ?? []).toContain('editing-turn.txt');
    const writes = () => update.mock.calls.filter(([name]) => name.endsWith(key)).length;
    expect(writes()).toBe(1);

    scripts.set('dev-model', () => ({ text: 'A reply with no edit.' }));
    await screen.send('Reply without touching a file.');
    await pumpWhile(() => !replies('dev').includes('A reply with no edit.'), screen.pump);
    expect(writes()).toBe(1);
  } finally {
    release();
    update.mockRestore();
  }
});

it('waits for Edit history to save before its Reload Window action while an editing turn is still open', async () => {
  const release = holdDebounce();
  let finishTurn!: () => void;
  const turn = new Promise<void>(resolve => { finishTurn = resolve; });
  let allowSave!: () => void;
  const acknowledge = new Promise<void>(resolve => { allowSave = resolve; });
  const baseUpdate = context.workspaceState.update.bind(context.workspaceState);
  let saving = false;
  const update = vi.spyOn(context.workspaceState, 'update').mockImplementation(async (name, value) => {
    if (name.endsWith(key)) {
      saving = true;
      await acknowledge;
    }
    await baseUpdate(name, value);
  });
  const reload = vi.fn();
  const folders = host.overrides['vscode.workspace.workspaceFolders'];
  const prompt = host.overrides['vscode.window.showInformationMessage'];
  const execute = host.overrides['vscode.commands.executeCommand'];
  let toolReturned = false;
  try {
    await screen.select('dev');
    scripts.set('dev-model', async request => {
      if (lastToolResult(request)) {
        toolReturned = true;
        await turn;
        return { text: 'The open edit finished.' };
      }
      return { calls: [{ name: 'write_file', args: { path: 'open-edit.txt', content: 'edit before reload' } }] };
    });
    await screen.send('Edit the file and keep this turn open.');
    await pumpWhile(() => !toolReturned, screen.pump);
    expect(existsSync(join(workspace, 'open-edit.txt'))).toBe(true);
    expect(history()?.items.some(entry => entry.path === 'open-edit.txt') ?? false).toBe(false);
    host.overrides['vscode.window.showInformationMessage'] = async () => 'Reload Window';
    host.overrides['vscode.commands.executeCommand'] = async (command: string) => {
      if (command === 'workbench.action.reloadWindow') reload(history()?.items.map(entry => entry.path));
    };
    host.overrides['vscode.workspace.workspaceFolders'] = [{ uri: vscode.Uri.file(join(workspace, 'next')), name: 'next', index: 0 }];
    onFoldersChanged();
    await pumpWhile(() => !saving && !reload.mock.calls.length, screen.pump);
    expect(saving).toBe(true);
    expect(reload).not.toHaveBeenCalled();
    allowSave();
    await pumpWhile(() => !reload.mock.calls.length, screen.pump);
    expect(reload).toHaveBeenCalledWith(expect.arrayContaining(['open-edit.txt']));
  } finally {
    allowSave();
    host.overrides['vscode.workspace.workspaceFolders'] = folders;
    host.overrides['vscode.window.showInformationMessage'] = prompt;
    host.overrides['vscode.commands.executeCommand'] = execute;
    finishTurn();
    await screen.pump();
    release();
    update.mockRestore();
  }
});
