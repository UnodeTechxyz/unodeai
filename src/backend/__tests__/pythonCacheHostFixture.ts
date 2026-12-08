import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { vi } from 'vitest';
import { createDirectCommandPreparer } from '../DirectCommandExecution';
import { declaredDirectShellIdentity } from '../CommandShell';
import { sanitizedCommandEnv } from '../commandEnv';
import { prepareOwnedPythonCache, pythonCacheEnvironment, terminalPythonCacheEnvironment, type OwnedPythonCache } from '../PythonCache';
import { isFileBackedStorageScheme } from '../../security/SecurityControlLocations';
import type { TerminalManager } from '../../terminal/TerminalManager';

// Like the extracted S3 host harness, execute actual extension.ts declarations without loading VS Code.
const source = ts.createSourceFile('extension.ts', readFileSync('src/extension.ts', 'utf8'), ts.ScriptTarget.Latest, true);
const names = ['directCommandPreparer', 'terminalManager', 'agentPythonCaches', 'currentPythonCache'];
const declarations = names.map(name => {
  const node = source.statements.find(statement =>
    (ts.isFunctionDeclaration(statement) && statement.name?.text === name)
    || (ts.isVariableStatement(statement) && statement.declarationList.declarations.some(d => d.name.getText(source) === name)));
  if (!node) throw new Error(`Missing actual ${name}`);
  return node.getText(source);
});
const actual = ts.transpileModule(declarations.join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

export function pythonCacheHost(storage: { scheme: string; fsPath: string }, workspaceRoots: string[]) {
  const agentEnvironment: NodeJS.ProcessEnv = {};
  const terminalSetting: Record<string, string | null> = {};
  const debug = vi.fn();
  const host = {
    extensionContext: { globalStorageUri: storage },
    vscode: { workspace: {
      workspaceFolders: workspaceRoots.map(fsPath => ({ uri: { fsPath } })),
      getConfiguration: (section: string) => ({ get: (key: string) => {
        const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux';
        if (section !== 'terminal.integrated' || key !== `env.${platform}`) throw Error('Unexpected terminal setting');
        return terminalSetting;
      } }),
    } },
    sessionManager: { get: () => ({ config: { env: agentEnvironment } }) },
    outputChannel: { debug },
    prepareOwnedPythonCache, pythonCacheEnvironment, terminalPythonCacheEnvironment, isFileBackedStorageScheme,
    createDirectCommandPreparer, sanitizedCommandEnv,
    resolveDeclaredDirectShell: () => ({ identity: declaredDirectShellIdentity(), executable: process.execPath }),
    resolveHostProgram: vi.fn(),
    // The real options/callbacks are captured, without instantiating a VS Code terminal.
    TerminalManager: class {
      constructor(readonly deps: ConstructorParameters<typeof TerminalManager>[0]) {}
    },
  };
  const extracted = new Function('host', `with (host) { ${actual}; return { currentPythonCache, directCommandPreparer, terminalManager }; }`)(host) as {
    currentPythonCache(agentId?: string): OwnedPythonCache | undefined;
    directCommandPreparer: ReturnType<typeof createDirectCommandPreparer>;
    terminalManager: { deps: ConstructorParameters<typeof TerminalManager>[0] };
  };
  return { ...extracted, agentEnvironment, terminalSetting, debug };
}
