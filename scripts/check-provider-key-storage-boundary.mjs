import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

const ROOT = process.cwd();
const SOURCE_ROOT = join(ROOT, 'src');

function fail(message) {
  console.error(`provider-key storage boundary check failed: ${message}`);
  process.exitCode = 1;
}

function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      return entry.name === '__tests__' ? [] : sourceFiles(fullPath);
    }
    return entry.isFile() && entry.name.endsWith('.ts') ? [fullPath] : [];
  });
}

function countMatches(text, pattern) {
  return [...text.matchAll(pattern)].length;
}

function requireMatch(text, pattern, message) {
  if (!pattern.test(text)) {
    fail(message);
  }
}

// Use syntax-tree ownership rather than a cross-function regex for the lease/completion boundary.
function parse(path, text) {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
}

function nodes(root, predicate) {
  const matches = [];
  function visit(node) {
    if (predicate(node)) matches.push(node);
    ts.forEachChild(node, visit);
  }
  if (root) visit(root);
  return matches;
}

function compact(node) {
  return node?.getText().replace(/\s+/g, '') ?? '';
}

function bodyOf(tree, kind, name) {
  const declarations = nodes(tree, (node) => kind(node) && node.name?.getText() === name);
  return declarations.length === 1 ? declarations[0].body : undefined;
}

function references(tree, name) {
  return nodes(tree, (node) => (ts.isIdentifier(node) || ts.isStringLiteral(node)) && node.text === name);
}

function checkCustomGatewayCompletion(customStore) {
  const tree = parse('CustomGatewayProfileStore.ts', customStore);
  for (const [name, connectionId] of [['add', 'connectionId'], ['replaceApiKey', 'current.connectionId']]) {
    const body = bodyOf(tree, ts.isMethodDeclaration, name);
    const statements = body?.statements ?? [];
    const replace = name === 'replaceApiKey';
    const transaction = statements.at(replace ? -3 : -2);
    const declaration = transaction && ts.isVariableStatement(transaction)
      && transaction.declarationList.declarations.length === 1
      ? transaction.declarationList.declarations[0] : undefined;
    const initializer = declaration?.initializer;
    const leaseCall = initializer && ts.isAwaitExpression(initializer) && ts.isCallExpression(initializer.expression)
      ? initializer.expression : undefined;
    const callback = leaseCall?.arguments[0];
    const transition = replace ? 'current,next,' : '';
    if (compact(declaration?.name) !== `{snapshot,${transition}identity}`
      || compact(leaseCall?.expression) !== 'this.lock.runExclusive'
      || !callback || !ts.isArrowFunction(callback) || !ts.isBlock(callback.body)
      || !callback.body.statements.some((statement) => compact(statement) === 'awaitthis.storeStagedSecretOrCleanUp(lease,secretRef,apiKey);')
      || compact(callback.body.statements.at(-2)) !== 'registry=awaitthis.finishRegistryWrittenOperation(registry,lease);'
      || compact(callback.body.statements.at(-1)) !== `return{snapshot:this.snapshotOf(registry),${transition}identity:{connectionId:${connectionId},secretName:secretRef}};`
      || (replace && compact(statements.at(-2)) !== 'if(snapshot.profiles.some(profile=>profile.connectionId===current.connectionId&&profile.secretRef===next.secretRef)){this.options.onKeyRevisionCommitted?.(current,next);}')
      || compact(statements.at(-1)) !== 'returnthis.completeCommittedKey(snapshot,identity,onFollowUpIncomplete);') {
      fail(`custom gateway ${name} must stage within the awaited lease and return through the committed-key boundary after it.`);
    }
  }

  const completion = bodyOf(tree, ts.isMethodDeclaration, 'completeCommittedKey');
  if (references(tree, 'completeCommittedKey').length !== 3 // definition + Add and Replace only
    || references(tree, 'onUserInitiatedProviderKeyCommitted').length !== 2 // option + completion only
    || completion?.statements.length !== 4
    || !ts.isIfStatement(completion.statements[0])
    || compact(completion.statements[0].expression) !== '!snapshot.profiles.some((profile)=>profile.connectionId===identity.connectionId&&profile.secretRef===identity.secretName)'
    || compact(completion.statements[1]) !== 'constincomplete=awaitthis.options.onUserInitiatedProviderKeyCommitted?.(identity);'
    || compact(completion.statements[2]) !== 'if(incomplete?.length)onFollowUpIncomplete?.(incomplete);'
    || compact(completion.statements[3]) !== 'returnsnapshot;'
    || references(tree, 'storeUserInitiatedProviderKey').length !== 0
    || references(tree, 'completeUserInitiatedProviderKey').length !== 0) {
    fail('custom gateway committed-key hook must be reached only by Add and Replace, never under the lease or by legacy import.');
  }

  const staged = bodyOf(tree, ts.isMethodDeclaration, 'storeStagedSecretOrCleanUp');
  const stagedCalls = nodes(staged, ts.isCallExpression).map((call) => compact(call));
  if (references(tree, 'storeStagedSecretOrCleanUp').length !== 4 // definition, Add, Replace, silent import
    || compact(staged?.statements[0]) !== 'awaitlease.renew();'
    || compact(staged?.statements[1]) !== 'awaitthis.options.secrets.store(secretRef,apiKey);'
    || stagedCalls.filter((call) => call === 'this.options.secrets.store(secretRef,apiKey)').length !== 1
    || stagedCalls.some((call) => ![
      'lease.renew()', 'this.options.secrets.store(secretRef,apiKey)',
      'lease.assertOwnership()', 'this.options.secrets.delete(secretRef)',
    ].includes(call))) {
    fail('custom gateway staged storage must own the sole credential write and must not call the interactive boundary or a prompt.');
  }
}

function checkHostCompletion(extension, store) {
  const host = parse('extension.ts', extension);
  const wiring = nodes(host, (node) => ts.isCallExpression(node)
    && compact(node.expression) === 'createVSCodeCustomGatewayProfileStore');
  const options = wiring[0]?.arguments[1];
  const completion = bodyOf(host, ts.isFunctionDeclaration, 'completeCommittedCustomGatewayKey');
  if (wiring.length !== 1 || !options || !ts.isObjectLiteralExpression(options)
    || !options.properties.some((property) => compact(property) === 'onUserInitiatedProviderKeyCommitted:completeCommittedCustomGatewayKey')
    || references(host, 'onUserInitiatedProviderKeyCommitted').length !== 1
    || !completion?.statements.some((statement) => ts.isExpressionStatement(statement)
      && ts.isAwaitExpression(statement.expression) && ts.isCallExpression(statement.expression.expression)
      && compact(statement.expression.expression.expression) === 'completeUserInitiatedProviderKey')) {
    fail('extension.ts must wire the committed gateway hook to the shared provider-key completion boundary.');
  }
  const callback = nodes(host, (node) => ts.isPropertyAssignment(node) && compact(node.name) === 'storeUserInitiatedProviderKey');
  const persist = bodyOf(host, ts.isFunctionDeclaration, 'persistUserInitiatedProviderKey');
  if (callback.length !== 1
    || compact(callback[0]?.initializer) !== '(secretName,value,connectionId)=>persistUserInitiatedProviderKey({secretName,value,connectionId,storeSecret:async()=>{awaitkeyGuard?.beforeStore();awaitsecrets.set(secretName,value);keyGuard?.onStored(value);},},options.localKeySave)'
    || compact(persist) !== '{awaitqueueProviderKeyUpdate(()=>storeUserInitiatedProviderKey({...input,...providerKeyFollowUpPorts(localOnly)}));}') {
    fail('extension.ts ordinary credential write must remain a callback into persistUserInitiatedProviderKey.');
  }

  const ordinary = bodyOf(parse('UserInitiatedProviderKeyStore.ts', store), ts.isFunctionDeclaration, 'storeUserInitiatedProviderKey');
  if (ordinary?.statements.length !== 2
    || compact(ordinary.statements[0]) !== 'awaitinput.storeSecret();'
    || compact(ordinary.statements[1]) !== 'awaitcompleteUserInitiatedProviderKey(input);') {
    fail('storeUserInitiatedProviderKey must store the credential before calling the shared completion boundary.');
  }
}

/**
 * Credential storage has a deliberately tiny set of low-level adapters. Scan the whole production
 * surface so a new UI door cannot create another `secrets.set()` bypass in an otherwise uninspected file.
 * This is purposefully broad over common SecretStorage variable names; a false positive asks the author to
 * make the storage ownership explicit, whereas a false negative recreates the defect this gate prevents.
 */
const CREDENTIAL_WRITE = /\b(?:[A-Za-z_$][\w$]*\.)*(?:secrets|secretStorage|storage)\.(?:set|store)\s*\(/gi;
const ALLOWED_CREDENTIAL_WRITE_FILES = new Set([
  'extension.ts', // two silent exceptional writes and one callback into the user-initiated boundary
  'connections/CustomGatewayProfileStore.ts', // staged custom gateway write; checked below for boundary routing
  'connections/CustomGatewayProfileStoreVscode.ts', // VS Code SecretStorage adapter only
  'secrets/SecretsManager.ts', // VS Code SecretStorage adapter only
]);

function collectCredentialWrites(sources) {
  const writes = [];
  for (const [path, text] of sources) {
    for (const match of text.matchAll(CREDENTIAL_WRITE)) {
      const offset = match.index ?? 0;
      const line = text.slice(0, offset).split(/\r?\n/).length;
      writes.push({ path, line, surface: match[0].replace(/\s+/g, ' ') });
    }
  }
  return writes;
}

if (!existsSync(SOURCE_ROOT)) {
  fail('src directory is missing.');
} else {
  const sources = new Map(sourceFiles(SOURCE_ROOT).map((file) => [
    relative(SOURCE_ROOT, file).replaceAll('\\', '/'),
    readFileSync(file, 'utf8'),
  ]));
  const required = [
    ['secrets/UserInitiatedProviderKeyStore.ts', /export\s+async\s+function\s+storeUserInitiatedProviderKey\b/],
    ['dialogs.ts', /storeUserInitiatedProviderKey\s*:/],
    ['extension.ts', /onUserInitiatedProviderKeyCommitted\s*:\s*completeCommittedCustomGatewayKey/],
    ['connections/CustomGatewayProfileStore.ts', /onUserInitiatedProviderKeyCommitted\s*\?:/],
  ];
  for (const [path, marker] of required) {
    if (!marker.test(sources.get(path) ?? '')) {
      fail(`${path} no longer participates in the shared user-initiated provider-key boundary.`);
    }
  }

  const dialogs = sources.get('dialogs.ts') ?? '';
  if (/d\.secrets\.(?:set|promptAndStore)\s*\(/.test(dialogs)) {
    fail('dialogs.ts stores a credential directly instead of calling storeUserInitiatedProviderKey.');
  }
  const creationDoorCalls = countMatches(dialogs, /await\s+promptAndStoreProviderKey\s*\(\s*d\s*,\s*secretName\s*\)/g);
  if (creationDoorCalls !== 3) {
    fail(`expected Team, Solo, and Add Agent to share the provider-key prompt helper; found ${creationDoorCalls} callers.`);
  }
  requireMatch(
    dialogs,
    /await\s+d\.storeUserInitiatedProviderKey\s*\(\s*secretName\s*,/,
    'the command-palette key dialog bypasses the shared user-initiated provider-key boundary.',
  );

  const settingsBridge = sources.get('settings/SettingsBridge.ts') ?? '';
  if (/\bset\s*\(\s*name\s*:\s*string\s*,\s*value\s*:\s*string\s*\)/.test(settingsBridge)
    || /this\.secrets\.set\s*\(/.test(settingsBridge)) {
    fail('SettingsBridge retains a credential-store bypass. Route it or delete it.');
  }

  const extension = sources.get('extension.ts') ?? '';
  requireMatch(
    extension,
    /promptAndStoreSecret\s*:\s*\(\s*secretName\s*,\s*displayName\s*\)\s*=>\s*dialogs\.promptAndStoreProviderKey\s*\(\s*dialogDeps\(\)\s*,\s*secretName\s*,\s*displayName\s*\)/,
    'Settings > Account does not use the provider-key prompt and storage boundary.',
  );
  // v0.9.106: the setup wizard and its own key write were removed. The Chat's first-task screen and the setup guide
  // set a key through the shared readiness service, whose key operation is dialogs.promptAndStoreProviderKey, the same
  // prompt and boundary as Settings > Edit; first use's key repair goes through that operation.
  requireMatch(
    extension,
    /storeKey\s*:\s*\(\s*secretName\s*\)\s*=>\s*dialogs\.promptAndStoreProviderKey\s*\(\s*dialogDeps\(\)\s*,\s*secretName\s*\)/,
    'the first-task screen and the setup guide do not use the provider-key prompt and storage boundary.',
  );
  // First use has two key prompts: the readiness repair and the paste cards. Both go through one function.
  requireMatch(extension, /function\s+storeFirstUseKey\s*\(secretName: string\)\s*:\s*Promise<boolean>\s*\{\s*return\s+dialogs\.promptAndStoreProviderKey\(dialogDeps\(\{ localKeySave: true \}\), secretName, undefined, true\);\s*\}/,
    'First-use paste must use the shared key prompt with its local follow-up.');
  requireMatch(extension, /\n\s*storeFirstUseKey,\n/,
    "First use's key repair must use the shared first-use key prompt.");
  requireMatch(extension, /pasteKey\s*:\s*async\s*\(id\)\s*=>\s*\{[^}]*return\s+!!profile\?\.apiKeySecretName\s*&&\s*storeFirstUseKey\(profile\.apiKeySecretName\);/,
    "First use's paste cards must use the shared first-use key prompt.");
  requireMatch(
    sources.get('firstUse/readinessService.ts') ?? '',
    /case\s+'set-api-key'\s*:\s*case\s+'unode-onboarding'\s*:\s*return\s+await\s+host\.storeFirstUseKey\s*\(\s*action\.secretName\s*\)/,
    "the first-task screen's key repair does not use the readiness service's key prompt.",
  );

  const writes = collectCredentialWrites(sources);
  for (const write of writes) {
    if (!ALLOWED_CREDENTIAL_WRITE_FILES.has(write.path)) {
      fail(`${write.path}:${write.line} has an unrecognised credential write surface (${write.surface}). Add a reviewed boundary route instead.`);
    }
  }

  const extensionWrites = writes.filter((write) => write.path === 'extension.ts');
  if (extensionWrites.length !== 3
    || !/await\s+secrets\.set\s*\(\s*['"]UNODE_API_KEY['"]\s*,\s*roamKey\s*\)/.test(extension)
    || !/await\s+secrets\.set\s*\(\s*['"]UNODE_API_KEY['"]\s*,\s*['"]sk-e2e-offline['"]\s*\)/.test(extension)
    || countMatches(extension, /storeSecret\s*:\s*async\s*\(\s*\)\s*=>\s*\{\s*await\s+keyGuard\?\.beforeStore\(\);\s*await\s+secrets\.set\s*\(/g) !== 1) {
    fail('extension.ts credential writes must be exactly the two silent exceptions and one callback into persistUserInitiatedProviderKey.');
  }

  const customStore = sources.get('connections/CustomGatewayProfileStore.ts') ?? '';
  const customWrites = writes.filter((write) => write.path === 'connections/CustomGatewayProfileStore.ts');
  if (customWrites.length !== 1) {
    fail(`expected one staged custom-gateway credential write surface, found ${customWrites.length}.`);
  }
  checkCustomGatewayCompletion(customStore);
  checkHostCompletion(extension, sources.get('secrets/UserInitiatedProviderKeyStore.ts') ?? '');

  if (!process.exitCode) {
    console.log(`provider-key storage boundary check passed (${sources.size} production TypeScript files; ${writes.length} reviewed credential write surfaces).`);
  }
}
