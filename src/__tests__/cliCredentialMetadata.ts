import ts from 'typescript';
import { createHash } from 'node:crypto';

const homeExpression = `environmentValue(environment, 'CODEX_HOME', process.platform) || path.join(
  (process.platform === 'win32' ? environmentValue(environment, 'USERPROFILE', process.platform) || environmentValue(environment, 'HOME', process.platform) : environmentValue(environment, 'HOME', process.platform)) || os.homedir(), '.codex')`;
const publisherBody = `{
  if (!path.isAbsolute(home) || windowsNameProblem(home)) return;
  this.controlFiles = [{ kind: 'codex-config', path: path.join(home, 'config.toml') },
    { kind: 'codex-auth', path: path.join(home, 'auth.json') }];
  this.deps?.onControlFiles?.(this.controlFiles.map(file => ({ ...file })));
}`;
function tokens(text: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const result: string[] = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) result.push(`${kind}:${scanner.getTokenText()}`);
  return JSON.stringify(result);
}
const walk = (node: ts.Node, visit: (node: ts.Node) => void): void => {
  visit(node); ts.forEachChild(node, child => walk(child, visit));
};

/** Reviewed S3 location publication only. Exact syntax and home-value uses are pinned; no file-read exemption. */
export function reviewedCredentialMetadata(source: ts.SourceFile, relativeFile: string): Set<ts.Node> {
  const allowed = reviewedHomeLocationMetadata(source, relativeFile);
  if (relativeFile === 'src/backend/localReadScope.ts') return reviewedProfileRootMetadata(source);
  if (relativeFile !== 'src/backend/CodexBackend.ts') return allowed;
  const methods: ts.MethodDeclaration[] = [];
  walk(source, node => { if (ts.isMethodDeclaration(node)) methods.push(node); });
  const publishers = methods.filter(method => method.name.getText(source) === 'publishCodexControlHome');
  const spawns = methods.filter(method => method.name.getText(source) === 'spawnAppServer');
  if (publishers.length !== 1 || spawns.length !== 1) return allowed;
  const publisher = publishers[0].body, spawn = spawns[0].body;
  if (!publisher || !spawn || tokens(publisher.getText(source)) !== tokens(publisherBody)) return allowed;
  const homes: ts.Identifier[] = [], initializers: ts.Expression[] = [];
  let publishes = 0;
  walk(spawn, node => {
    if (ts.isIdentifier(node) && node.text === 'home') homes.push(node);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'home'
      && node.initializer && tokens(node.initializer.getText(source)) === tokens(homeExpression)) initializers.push(node.initializer);
    if (ts.isCallExpression(node) && tokens(node.getText(source)) === tokens('this.publishCodexControlHome(path.resolve(this.workspaceRoot, home))')) publishes++;
  });
  // A new read or alias of home, or an edited initializer/publication, invalidates this whole exception.
  if (homes.length !== 2 || initializers.length !== 1 || publishes !== 1) return allowed;
  walk(initializers[0], node => allowed.add(node));
  walk(publisher, node => allowed.add(node));
  return allowed;
}

/** These home lookups locate installed programs/fonts or abbreviate a displayed path.
 * Pin the full declaration's non-trivia tokens so edits to the lookup or its uses require review.
 * Each pin exempts exactly one homedir call.
 */
const reviewedHomeLocations: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'src/backend/cliRuntime.ts': {
    discoverClaudeCliCandidates: 'c507a742479df53c49c50900674664d13bb7566958938a2e293f33c86252c4a9', // 96b2deba: native/npm/editor executable candidates only.
    discoverCodexExtensionCandidates: '5b7f477fe6c8f2cf6814129aaa929e42069adf7fd57c69c9e727ffcad4b80fc2', // 96b2deba: editor extension executable inventory only.
    classifyCliSource: '37b13f0ff8bbd8e9222106a59b547f52544de633d98bcfacf41c869cff0d75c4', // 96b2deba: compares install paths for display.
    npmGlobalRoots: 'ca39258192f499b637b2b9e950c7039d688f64b2da0705a79b7e8f351bbbdd3a', // 96b2deba: constructs npm installation roots, not npm config.
  },
  'src/backend/codexCliPath.ts': {
    discoverCodexCliCandidates: '1fba623d6634cfb264e817402e42020a31c6c4c37e78455d810ad27f6a62e69f', // 96b2deba: executable existence and physical identity only.
  },
  'src/backend/codexStartupStderr.ts': {
    CodexStartupStderr: '333dab497f5ca7e989a0c67aff8eb9ae5f428afd89a9e9f06dbf55b41ce3ef1f', // Abbreviates the home directory with ~ in startup diagnostics.
  },
  'src/backend/posixCliDiscovery.ts': {
    posixNpmRoots: '852af4af0a2ba284bd85c91e728db637876a5682f8964e331fd2b0396009a7b7', // 96b2deba: constructs conventional npm prefixes only.
    posixCliLocations: '5e0671f5031b530f26da355d6182660a55fa3a9135de58178a74041621f9b265', // 96b2deba: binary paths and bounded nvm version-directory inventory only.
  },
  'src/office/platform/PosixOfficeExport.ts': {
    posixLibreOfficeCandidates: 'e635d0a58de0a7d68e452500ae7360d7909400655525037e23a76221a5fd0cd8', // 88cf3664: user Applications; reads only app bundle metadata/native entry.
  },
  'src/office/platform/SystemFontPlatform.ts': {
    platformSystemFontCandidates: '8cb47f924366569d182d7ea37f19d1cc446febeaa758bace25fb9b70a88c87f6', // 67724d12: system/user font directories only.
  },
};

function reviewedHomeLocationMetadata(source: ts.SourceFile, relativeFile: string): Set<ts.Node> {
  const allowed = new Set<ts.Node>();
  const entries = reviewedHomeLocations[relativeFile];
  if (!entries) return allowed;
  for (const [name, digest] of Object.entries(entries)) {
    const declarations = source.statements.filter(node =>
      (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name?.text === name);
    if (declarations.length !== 1 || createHash('sha256').update(tokens(declarations[0].getText(source))).digest('hex') !== digest) continue;
    const calls: ts.CallExpression[] = [];
    walk(declarations[0], node => {
      if (ts.isCallExpression(node) && node.arguments.length === 0 && (ts.isIdentifier(node.expression)
        ? node.expression.text === 'homedir' : ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'homedir')) calls.push(node);
    });
    if (calls.length === 1) allowed.add(calls[0]);
  }
  return allowed;
}

/** A9 compares home identity only. A new read, alias, initializer or home use revokes this exact-site exception. */
function reviewedProfileRootMetadata(source: ts.SourceFile): Set<ts.Node> {
  const allowed = new Set<ts.Node>(); const functions: ts.FunctionDeclaration[] = [];
  walk(source, node => { if (ts.isFunctionDeclaration(node) && node.name?.text === 'isImpliedLocalReadRoot') functions.push(node); });
  if (functions.length !== 1 || !functions[0].body) return allowed;
  const homes: ts.Identifier[] = []; const calls: ts.CallExpression[] = []; let initializers = 0; let comparisons = 0;
  walk(functions[0].body, node => {
    if (ts.isIdentifier(node) && node.text === 'home') homes.push(node);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'homedir') calls.push(node);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'home' && node.initializer
      && tokens(node.initializer.getText(source)) === tokens('accessPhysicalPath(homedir())')) initializers++;
    if (ts.isCallExpression(node) && tokens(node.getText(source)) === tokens('isPathInsideOrEqual(root, home)')) comparisons++;
  });
  if (homes.length === 2 && calls.length === 1 && calls[0].arguments.length === 0 && initializers === 1 && comparisons === 1) allowed.add(calls[0]);
  return allowed;
}
