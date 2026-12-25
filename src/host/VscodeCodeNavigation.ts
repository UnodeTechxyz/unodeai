/**
 * v0.9.110 (N1): the named VS Code adapter behind go_to_definition and find_references.
 *
 * It asks only the public language-service commands. `vscode.executeReferenceProvider` passes
 * `{ includeDeclaration: true }` to the provider (checked against VS Code 1.147.0), so a references answer may hold the
 * declaration. Outline uses the document-symbol provider and reports only the admitted document.
 */
import * as vscode from 'vscode';
import { samePath } from '../backend/folderAccess';
import { fileToolReachesAnotherComputer } from './namedOutsidePaths';
import { physicalOrResolved } from '../security/RepositoryCliConfig';
import type { RawOutline, RawOutlineSymbol } from '../navigation/FileOutline';
import {
  FIND_REFERENCES_TOOL,
  type CodeNavigationHost,
  type CodeNavigationTool,
  type NavigationDocument,
  type RawNavigationLocation,
} from '../navigation/CodeNavigation';

interface VscodeNavigationDocument extends NavigationDocument {
  readonly uri: vscode.Uri;
}

function isLocationLink(value: vscode.Location | vscode.LocationLink): value is vscode.LocationLink {
  return (value as vscode.LocationLink).targetUri !== undefined;
}

function rangeOf(range: vscode.Range): RawNavigationLocation['range'] {
  return { startLine: range.start.line, startCharacter: range.start.character, endLine: range.end.line, endCharacter: range.end.character };
}

const OUTLINE_KINDS = [
  'File', 'Module', 'Namespace', 'Package', 'Class', 'Method', 'Property', 'Field', 'Constructor', 'Enum',
  'Interface', 'Function', 'Variable', 'Constant', 'String', 'Number', 'Boolean', 'Array', 'Object',
  'Key', 'Null', 'EnumMember', 'Struct', 'Event', 'Operator', 'TypeParameter',
] as const;

function outlineKind(kind: unknown): string | undefined {
  if (typeof kind !== 'number' || !Number.isSafeInteger(kind)) return undefined;
  const name = OUTLINE_KINDS.find(candidate => vscode.SymbolKind[candidate] === kind);
  return name?.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase() ?? 'unknown';
}

type ProviderSymbol = Partial<vscode.DocumentSymbol & vscode.SymbolInformation>;

function optionalRange(range: vscode.Range | undefined): RawOutlineSymbol['range'] {
  return range?.start && range?.end ? rangeOf(range) : undefined;
}

function isOutlineDocument(uri: vscode.Uri, target?: vscode.Uri): boolean {
  return uri.scheme === 'file' && target?.scheme === uri.scheme && target.authority === uri.authority
    && typeof target.fsPath === 'string' && !fileToolReachesAnotherComputer(target.fsPath)
    && samePath(physicalOrResolved(target.fsPath), uri.fsPath);
}

function projectOutline(answer: unknown[], uri: vscode.Uri): RawOutline {
  const roots: RawOutlineSymbol[] = [];
  let foreign = false;
  const projected = new Map<ProviderSymbol, RawOutlineSymbol>();
  const pending = answer.slice().reverse().map(raw => ({ raw, output: roots }));
  while (pending.length) {
    const { raw, output } = pending.pop()!;
    if (!raw || typeof raw !== 'object') { output.push({}); continue; }
    const item = raw as ProviderSymbol;
    if (item.location?.uri && !isOutlineDocument(uri, item.location.uri)) { foreign = true; continue; }
    const existing = projected.get(item);
    if (existing) { output.push(existing); continue; }
    const node: RawOutlineSymbol = { name: item.name, kind: outlineKind(item.kind),
      range: optionalRange(item.range ?? item.location?.range) };
    projected.set(item, node);
    output.push(node);
    // VS Code's command can attach both a location and explicit children to a symbol.
    if (Array.isArray(item.children)) {
      const children: RawOutlineSymbol[] = [];
      node.children = children;
      for (let index = item.children.length - 1; index >= 0; index--) {
        pending.push({ raw: item.children[index], output: children });
      }
    }
  }
  return { roots, ...(foreign ? { incomplete: true } : {}) };
}

export class VscodeCodeNavigation implements CodeNavigationHost {
  readonly outline = {
    symbols: async (document: NavigationDocument): Promise<RawOutline | undefined> => {
      const uri = (document as VscodeNavigationDocument).uri;
      const answer = await vscode.commands.executeCommand<unknown>('vscode.executeDocumentSymbolProvider', uri);
      return Array.isArray(answer) ? projectOutline(answer, uri) : undefined;
    },
  };

  async openDocument(physicalPath: string): Promise<NavigationDocument> {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(physicalPath));
    const wrapped: VscodeNavigationDocument = {
      uri: document.uri,
      version: document.version,
      isDirty: document.isDirty,
      lineCount: document.lineCount,
      lineText: (line0: number) => document.lineAt(line0).text,
    };
    return wrapped;
  }

  async locate(tool: CodeNavigationTool, document: NavigationDocument, line0: number, character0: number): Promise<RawNavigationLocation[] | undefined> {
    const uri = (document as VscodeNavigationDocument).uri;
    const position = new vscode.Position(line0, character0);
    const command = tool === FIND_REFERENCES_TOOL ? 'vscode.executeReferenceProvider' : 'vscode.executeDefinitionProvider';
    const answer = await vscode.commands.executeCommand<Array<vscode.Location | vscode.LocationLink> | undefined>(command, uri, position);
    if (!Array.isArray(answer)) return undefined;
    return answer.map((item) => {
      const target = isLocationLink(item) ? item.targetUri : item.uri;
      const range = isLocationLink(item) ? item.targetSelectionRange ?? item.targetRange : item.range;
      // Only a location this host can name as a file is named; any other scheme is counted unsupported, never fetched.
      const sameHost = target.scheme === uri.scheme && target.authority === uri.authority && target.scheme === 'file';
      // v0.9.110: whether it is in the queried document itself, compared as the platform compares paths: a provider
      // may spell the same Windows file with another case.
      const sameDocument = sameHost && samePath(target.fsPath, uri.fsPath);
      return { ...(sameHost ? { filePath: target.fsPath } : {}), range: rangeOf(range), ...(sameDocument ? { sameDocument: true as const } : {}) };
    });
  }
}
