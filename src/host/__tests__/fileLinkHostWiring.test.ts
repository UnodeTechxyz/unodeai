import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { evaluateWiring, extensionAssignment, extensionConstant, extensionFunction, extensionWiring } from '../../views/__tests__/support/extensionWiring';
import { revealInOsLabel } from '../fileActions';
import { fileNavigationLocation, type FileNavigationLocation } from '../ExecutionHostFacts';
import { isFileBackedStorageScheme } from '../../security/SecurityControlLocations';
import { agentConfig, navigationHost, tempFolder } from '../../views/__tests__/support/fileNavigationHost';

/*
 * v0.9.102: the extension's own runtime wiring of chat file navigation, run from src/extension.ts against a recorded
 * VS Code: how a checked file opens, how it is revealed, and the notification shown when the clicked surface is gone.
 */
function vscodeDouble(choice?: string) {
  return {
    Uri: { file: (fsPath: string) => ({ scheme: 'file', fsPath }) },
    commands: { executeCommand: vi.fn(async () => undefined) },
    env: { clipboard: { writeText: vi.fn(async () => undefined) } },
    window: { showWarningMessage: vi.fn(async () => choice) },
  };
}

function runtime(vscode: ReturnType<typeof vscodeDouble>, openRecordedFile = vi.fn(async () => undefined),
  exportFilePdfForPerson = vi.fn(async () => undefined), location: 'local' | 'remote' = 'local') {
  const scope = {
    vscode, openRecordedFile, exportFilePdfForPerson, currentFileNavigationLocation: () => location,
    COPY_REFERENCE_PATH: extensionConstant('COPY_REFERENCE_PATH'),
    // v0.9.108 (L1): the extension's own label, VS Code's words for this platform.
    REVEAL_IN_OS: revealInOsLabel(process.platform),
  };
  const wired = <T,>(name: string) => evaluateWiring<T>(extensionWiring('OrchestrationHostAdapter', 0, name), scope);
  return {
    openRecordedFile: wired<(path: string, position?: unknown) => Promise<void>>('openRecordedFile'),
    revealRecordedFile: wired<(path: string) => Promise<void>>('revealRecordedFile'),
    exportRecordedFilePdf: wired<(agentId: string, path: string) => Promise<unknown>>('exportRecordedFilePdf'),
    warnFileNavigation: wired<(message: string, reference: string, reveal?: () => Promise<void>) => void>('warnFileNavigation'),
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('the extension wires chat file navigation to VS Code', () => {
  it('PDF completion keeps local choices and checked callbacks, but remote completion is an itemless result', async () => {
    const ws = tempFolder({ 'report.pdf': 'PDF fixture' });
    try {
      const host = navigationHost([ws.root], [agentConfig('dev')]);
      const destination = path.join(ws.root, 'report.pdf');
      const message = 'The PDF was saved.';
      const reveal = revealInOsLabel(process.platform);
      let choose: ((value: string | undefined) => void) | undefined;
      const showInformationMessage = vi.fn(() => new Promise<string | undefined>(resolve => { choose = resolve; }));
      const showResultNotice = vi.fn();
      const notice = evaluateWiring<(agentId: string, destination: string, message: string) => void>(
        extensionFunction('showExportedPdfNotice'), {
          currentFileNavigationLocation: () => host.location.value, orchestrationHost: host.adapter,
          vscode: { window: { showInformationMessage } }, showResultNotice,
          OPEN_EXPORTED_PDF: extensionConstant('OPEN_EXPORTED_PDF'), REVEAL_IN_OS: reveal,
        });
      notice('dev', destination, message);
      expect(showInformationMessage).toHaveBeenLastCalledWith(message, 'Open PDF', reveal);
      choose?.('Open PDF');
      await settle();
      expect(host.opened).toEqual([{ path: destination }]);
      notice('dev', destination, message);
      choose?.(reveal);
      await settle();
      expect(host.revealed).toEqual([destination]);
      notice('dev', destination, message);
      host.location.value = 'virtual';
      choose?.(reveal);
      await settle();
      expect(host.revealed).toEqual([destination]);
      expect(host.notices.at(-1)?.message).toContain('virtual workspace folders');
      host.location.value = 'remote';
      notice('dev', destination, message);
      expect(showInformationMessage).toHaveBeenCalledTimes(3);
      expect(showResultNotice).toHaveBeenLastCalledWith('information', message + ' The PDF is on the remote host.');
    } finally { ws.cleanup(); }
  });
  it('shares the real activation qualification callback with both the adapter and provider', () => {
    const vscode = { env: { remoteName: undefined as string | undefined }, ExtensionKind: { Workspace: 2 },
      workspace: { workspaceFolders: [{ uri: { fsPath: path.join(os.tmpdir(), 'workspace'), scheme: 'file' } }], isTrusted: true } };
    const context = { globalStorageUri: { scheme: 'file' }, extension: { extensionKind: 2 } };
    const currentFileNavigationLocation = evaluateWiring<() => FileNavigationLocation>(
      extensionAssignment('currentFileNavigationLocation'), { vscode, context, fileNavigationLocation, isFileBackedStorageScheme });
    const scope = { vscode, currentFileNavigationLocation, workspaceRoot: () => '', configuredAdditionalRoots: () => [] };
    const adapter = evaluateWiring<() => { fileNavigationLocation(): FileNavigationLocation }>(
      extensionWiring('OrchestrationHostAdapter', 0, 'workspace'), scope)();
    const provider = evaluateWiring<() => FileNavigationLocation>(extensionWiring('ChatViewProvider', 1, 'fileNavigationLocation'), scope);
    expect(adapter.fileNavigationLocation).toBe(provider);
    expect(provider()).toBe('local');
    for (const remote of ['ssh-remote', 'wsl']) {
      vscode.env.remoteName = remote;
      expect(provider()).toBe('remote');
      expect(adapter.fileNavigationLocation()).toBe('remote');
      context.extension.extensionKind = 1;
      expect(provider()).toBe('unqualified');
      context.extension.extensionKind = 2;
    }
    context.globalStorageUri.scheme = 'memory';
    expect(provider()).toBe('unqualified');
    context.globalStorageUri.scheme = 'file';
    vscode.workspace.workspaceFolders.push({ uri: { fsPath: '', scheme: 'memory' } });
    expect(provider()).toBe('virtual');
  });
  it('opens a checked file through the system-aware opener with only its path and line', async () => {
    const open = vi.fn(async () => undefined);
    const file = path.join(os.tmpdir(), 'Docs', '\u5408\u540c.pdf');
    await runtime(vscodeDouble(), open).openRecordedFile(file, { line: 3 });
    expect(open).toHaveBeenCalledExactlyOnceWith(file, { line: 3 }, undefined, 'local');
  });

  it('reveals a checked file in the system file manager', async () => {
    const vscode = vscodeDouble();
    const file = path.join(os.tmpdir(), 'Docs', 'setup.bin');
    await runtime(vscode).revealRecordedFile(file);
    expect(vscode.commands.executeCommand).toHaveBeenCalledExactlyOnceWith('revealFileInOS', { scheme: 'file', fsPath: file });
  });

  it('notifies with Copy reference path, and with Reveal first when the file opens neither in the editor nor in an app', async () => {
    const copy = vscodeDouble('Copy reference path');
    runtime(copy).warnFileNavigation('"gone.md" does not exist.', 'gone.md');
    await settle();
    expect(copy.window.showWarningMessage).toHaveBeenCalledExactlyOnceWith('"gone.md" does not exist.', 'Copy reference path');
    expect(copy.env.clipboard.writeText).toHaveBeenCalledExactlyOnceWith('gone.md');

    const reveal = vi.fn(async () => undefined);
    const label = revealInOsLabel(process.platform);
    const choose = vscodeDouble(label);
    runtime(choose).warnFileNavigation('VS Code did not open "setup.bin" in the editor.', 'setup.bin', reveal);
    await settle();
    expect(choose.window.showWarningMessage).toHaveBeenCalledExactlyOnceWith('VS Code did not open "setup.bin" in the editor.',
      label, 'Copy reference path');
    expect(reveal).toHaveBeenCalledTimes(1);
    expect(choose.env.clipboard.writeText).not.toHaveBeenCalled();
  });

  it('remote warning offers literal copy only even with a Reveal callback', async () => {
    const vscode = vscodeDouble('Copy reference path');
    const reveal = vi.fn(async () => undefined);
    runtime(vscode, undefined, undefined, 'remote').warnFileNavigation('Not opened.', 'notes.md:9', reveal);
    await settle();
    expect(vscode.window.showWarningMessage).toHaveBeenCalledExactlyOnceWith('Not opened.', 'Copy reference path');
    expect(vscode.env.clipboard.writeText).toHaveBeenCalledExactlyOnceWith('notes.md:9');
    expect(reveal).not.toHaveBeenCalled();
  });

  it('v0.9.108 L1: the extension labels Reveal with its platform words and hands Export PDF to the person export', async () => {
    const source = readFileSync('src/extension.ts', 'utf8');
    expect(source).toMatch(/^const REVEAL_IN_OS = revealInOsLabel\(process\.platform\);$/m);
    const exported = vi.fn(async () => undefined);
    const report = path.join(os.tmpdir(), 'report.docx');
    await runtime(vscodeDouble(), undefined, exported).exportRecordedFilePdf('dev', report);
    expect(exported).toHaveBeenCalledExactlyOnceWith('dev', report);
  });
});
