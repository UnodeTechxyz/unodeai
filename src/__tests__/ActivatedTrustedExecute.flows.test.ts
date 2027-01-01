import * as fs from 'node:fs';
import * as path from 'node:path';
import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { commandShellIdentity } from '../backend/CommandShell';
import * as directCommand from '../backend/DirectCommandExecution';
import { allowActivatedFixtureCommand } from './support/activatedCliIsolation';
import {
  agent, type chatScreen, installActivatedExtension, lastToolResult, pumpWhile, replies, scripts, sibling, workspace,
} from './support/activatedHarness';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => {
  const mocked = (await import('./support/activatedVscode')).activatedVscodeModule(host);
  const workspaceFs = host.overrides['vscode.workspace.fs'] as typeof import('vscode').workspace.fs;
  const originalDelete = workspaceFs.delete;
  host.overrides['vscode.UIKind'] = { Desktop: 1 };
  host.overrides['vscode.env.uiKind'] = 1;
  const subscribe = () => ({ dispose() {} });
  host.overrides['vscode.window.tabGroups'] = { all: [], onDidChangeTabs: subscribe, onDidChangeTabGroups: subscribe };
  workspaceFs.isWritableFileSystem = (scheme: string) => scheme === 'file';
  workspaceFs.delete = async (uri, options) => {
    if (!options?.useTrash) return originalDelete(uri, options);
    expect(uri.fsPath).toBe(path.join(workspace, 'scratch-unpack'));
    expect(options).toMatchObject({ useTrash: true, recursive: true });
    fs.renameSync(uri.fsPath, path.join(sibling, 'fixture-trash'));
  };
  return mocked;
});
vi.mock('../host/postWriteDiagnosticsSettle', () => ({ POST_WRITE_DIAGNOSTICS_SETTLE_MS: 0 }));

let screen: ReturnType<typeof chatScreen>;
installActivatedExtension(host, (ready) => { screen = ready.screen; }, {
  agents: [agent('senior-dev', 'dev', 'Dev', 'trusted-execute-model')],
});

async function enableCommands() {
  const vscode = await import('vscode');
  await vscode.workspace.getConfiguration('unode').update('commandApproval', 'all', vscode.ConfigurationTarget.Global);
  await screen.select('dev');
}

it('denies a folder delete when its approval window is dismissed', async () => {
  await enableCommands();
  const folder = path.join(workspace, 'older-drafts');
  const target = path.join(folder, 'draft.txt');
  fs.mkdirSync(folder);
  fs.writeFileSync(target, 'keep this draft');
  const shell = vi.spyOn(directCommand, 'resolveDeclaredDirectShell').mockReturnValue({
    identity: commandShellIdentity('sh', 'direct-fallback'), executable: process.execPath,
  });
  const warningKey = 'vscode.window.showWarningMessage';
  const previous = host.overrides[warningKey] as (...args: unknown[]) => unknown;
  const prompt = vi.fn(async (...args: unknown[]) => {
    if (String(args[0]).startsWith('Dev wants to delete files in older-drafts.')) return undefined;
    return previous(...args);
  });
  host.overrides[warningKey] = prompt;
  const command = 'rm -rf older-drafts/draft.txt && git status';
  let result: string | undefined;
  scripts.set('trusted-execute-model', request => {
    result = lastToolResult(request);
    return result ? { text: 'Folder approval fixture finished.' } : { calls: [{ name: 'run_command', args: { command } }] };
  });
  try {
    await screen.send('Delete the fixture draft in older-drafts.');
    await pumpWhile(() => !replies('dev').includes('Folder approval fixture finished.'), screen.pump);
    expect(prompt).toHaveBeenCalledWith(
      'Dev wants to delete files in older-drafts. You can allow this for all files directly in this folder until the task ends.',
      { modal: true, detail: expect.stringContaining(command) },
      { title: 'Deny', isCloseAffordance: true }, { title: 'Allow once' }, { title: 'Allow for this folder' },
    );
    expect(result).toContain('run_command refused: consent. The user did not approve this, so it did not happen.');
    expect(fs.readFileSync(target, 'utf8')).toBe('keep this draft');
  } finally {
    host.overrides[warningKey] = previous;
    shell.mockRestore();
  }
}, 30_000);

it.runIf(process.platform === 'win32')('moves an agent-owned unpacked folder to the trash without asking', async () => {
  await enableCommands();
  const archive = new JSZip();
  archive.file('fixture.txt', 'archive test data');
  fs.writeFileSync(path.join(workspace, 'archive.zip'), await archive.generateAsync({ type: 'nodebuffer' }));
  fs.writeFileSync(path.join(workspace, 'make-folder.cjs'), "require('node:fs').mkdirSync('scratch-unpack')");
  const mkdir = 'node make-folder.cjs';
  const unpack = 'tar.exe -xf archive.zip -C scratch-unpack';
  const results: string[] = [];
  const calls = [
    { name: 'run_command', args: { command: mkdir } },
    { name: 'run_command', args: { command: unpack } },
    { name: 'delete_dir', args: { path: 'scratch-unpack' } },
  ];
  let step = 0;
  scripts.set('trusted-execute-model', (request) => {
    if (step > 0) results.push(lastToolResult(request) ?? '');
    const next = calls[step++];
    if (!next) return { text: 'Archive fixture finished.' };
    if ('command' in next.args && next.args.command) allowActivatedFixtureCommand(next.args.command, workspace);
    return { calls: [next] };
  });
  await screen.send('Inspect the archive and clean up your scratch files.');
  await pumpWhile(() => !replies('dev').includes('Archive fixture finished.'), screen.pump,
    { detail: () => JSON.stringify({ results, replies: replies('dev'), warnings: host.warnings }) });
  expect(results[2], JSON.stringify(results)).toContain('Moved scratch-unpack to the trash.');
  expect(host.warnings.some((message) => message.startsWith('Delete "scratch-unpack"'))).toBe(false);
  expect(fs.existsSync(path.join(workspace, 'scratch-unpack'))).toBe(false);
  expect(fs.readFileSync(path.join(sibling, 'fixture-trash', 'fixture.txt'), 'utf8')).toBe('archive test data');
}, 30_000);

it('continues a timed foreground command and returns its real output through check_command', async () => {
  await enableCommands();
  fs.writeFileSync(path.join(workspace, 'wait-for-release.cjs'), `
    const fs = require('node:fs');
    const timer = setInterval(() => {
      if (fs.existsSync('release-audit-job')) {
        fs.writeFileSync('audit-result.txt', 'fixture finished');
        console.log('audit continuation marker');
        clearInterval(timer);
      }
    }, 20);
    setTimeout(() => clearInterval(timer), 15000).unref();
  `);
  const command = 'node wait-for-release.cjs';
  allowActivatedFixtureCommand(command, workspace);
  const results: string[] = [];
  let step = 0;
  scripts.set('trusted-execute-model', (request) => {
    const result = lastToolResult(request) ?? '';
    if (step > 0) results.push(result);
    if (step++ === 0) return { calls: [{ name: 'run_command', args: { command, timeout_seconds: 1 } }] };
    // Release a surviving fixture child even if the foreground result lost its background ID.
    if (step === 2) fs.writeFileSync(path.join(workspace, 'release-audit-job'), '');
    const background = /ID: (bg_\d+)/.exec(result);
    if (background && result.includes('still running in the background')) {
      return { calls: [{ name: 'check_command', args: { id: background[1], wait_seconds: 5 } }] };
    }
    return { text: 'Background fixture finished.' };
  });
  await screen.send('Run the local audit job and collect its output.');
  await pumpWhile(() => !replies('dev').includes('Background fixture finished.'), screen.pump,
    { detail: () => JSON.stringify({ results, replies: replies('dev'), warnings: host.warnings }) });
  expect(results[0]).toContain('Command still running in the background. ID:');
  expect(results[1]).toContain('audit continuation marker');
  expect(fs.readFileSync(path.join(workspace, 'audit-result.txt'), 'utf8')).toBe('fixture finished');
}, 30_000);
