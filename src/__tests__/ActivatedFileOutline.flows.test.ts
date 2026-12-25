import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { agent, installActivatedExtension, lastToolResult, pumpWhile, replies, requests, scripts, workspace } from './support/activatedHarness';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));

const file = path.join(workspace, 'outline.ts');
const source = ['class Example {', '  act() {}', '}', ''];
const range = (startLine: number, startCharacter: number, endLine: number, endCharacter: number) => ({
  start: { line: startLine, character: startCharacter }, end: { line: endLine, character: endCharacter },
});
const provider = vi.fn(async (uri: unknown) => {
  const classSelection = range(0, 6, 0, 13);
  const methodSelection = range(1, 2, 1, 5);
  return [{ name: 'Example', kind: 4, location: { uri, range: range(0, 0, 3, 0) }, range: range(0, 0, 3, 0),
    selectionRange: classSelection, containerName: '', children: [
      { name: 'act', kind: 5, location: { uri, range: range(1, 2, 2, 0) }, range: range(1, 2, 2, 0),
        selectionRange: methodSelection, containerName: 'Example', children: [] },
    ] }];
});
const openDocument = vi.fn(async (uri) => ({ uri, version: 7, isDirty: false, lineCount: source.length,
  lineAt: (line: number) => ({ text: source[line] }) }));

let screen: Parameters<Parameters<typeof installActivatedExtension>[1]>[0]['screen'];
installActivatedExtension(host, ready => { screen = ready.screen; }, { agents: [agent('senior-dev', 'reader', 'Reader', 'outline-model')] });

it('serves the complete merged provider outline through the activated VS Code adapter and HTTP model route', async () => {
  fs.writeFileSync(file, source.join('\n'), 'utf8');
  host.overrides['vscode.SymbolKind'] = { Class: 4, Method: 5 };
  host.overrides['vscode.workspace.openTextDocument'] = openDocument;
  const execute = host.overrides['vscode.commands.executeCommand'] as ((method: string, ...args: unknown[]) => unknown) | undefined;
  host.overrides['vscode.commands.executeCommand'] = (method: string, ...args: unknown[]) => method === 'vscode.executeDocumentSymbolProvider'
    ? provider(args[0]) : execute?.(method, ...args);
  let calls = 0;
  let outline: string | undefined;
  scripts.set('outline-model', request => {
    calls++;
    if (calls === 1) return { calls: [{ name: 'file_outline', args: { path: 'outline.ts' } }] };
    outline = lastToolResult(request);
    return { text: 'The stand-in received the outline.' };
  });
  try {
    await screen.select('reader');
    await screen.send('Outline the sample file.');
    await pumpWhile(() => !replies('reader').includes('The stand-in received the outline.'), screen.pump);
    expect(requests.find(request => request.model === 'outline-model')?.tools?.map(tool => tool.function.name)).toContain('file_outline');
    expect(provider).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fsPath: file }));
    expect(openDocument).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fsPath: file }));
    expect(JSON.parse(outline!)).toMatchObject({ status: 'ok', returned: 2, total: 2, documentVersion: 7, complete: true,
      symbols: [{ name: 'Example', kind: 'class', startLine: 1, endLine: 3,
        children: [{ name: 'act', kind: 'method', startLine: 2, endLine: 2 }] }] });
  } finally {
    scripts.delete('outline-model');
  }
});
