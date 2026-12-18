/*
 * v0.9.97 P4: how the extension wires `save_attachment` for the CLI routes, held by its source because extension.ts
 * needs a VS Code host to run (review resolution §2: Claude and Codex reach the same host tool through the existing
 * tool channel; file effects design §3: the card shows destination, type, size and SHA-256 instead of a text diff).
 * What the tools and bridges do with it runs in WorkspaceToolsSaveAttachment, ClaudeSaveAttachment and
 * CodexSaveAttachment.
 */
import { readFileSync } from 'fs';
import * as path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const source = readFileSync(path.join(__dirname, '..', 'extension.ts'), 'utf8');
const between = (start: string, end: string) => {
  const from = source.indexOf(start);
  expect(from, start).toBeGreaterThan(-1);
  const to = source.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to);
};
/**
 * The whole argument object of the one `cliHostFileTools({ root: agentCwd, ... })` call that builds an agent's tools,
 * parsed rather than cut at the first `})`, which an inline closure among its fields (the recalculation Web access
 * wiring) also contains.
 */
const cliHostFileToolsArgument = (): string => {
  const parsed = ts.createSourceFile('extension.ts', source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'cliHostFileTools'
      && node.arguments.length === 1 && ts.isObjectLiteralExpression(node.arguments[0])
      && node.arguments[0].properties.some(property => ts.isPropertyAssignment(property)
        && property.name.getText(parsed) === 'root' && property.initializer.getText(parsed) === 'agentCwd')) {
      found.push(node.arguments[0].getText(parsed));
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  expect(found, 'cliHostFileTools({ root: agentCwd, ... })').toHaveLength(1);
  return found[0];
};

describe('the extension gives Claude and Codex agents the host file tools save_attachment runs on', () => {
  it('builds them for a CLI agent that may write, with the write approval, write policy, request limit and attachment store', () => {
    expect(source).toMatch(/const hostFileTools = kind !== 'openai-compat' && \(cliMayWrite \|\| cliMayExecute\)\s*\? cliHostFileTools\(\{/);
    const built = cliHostFileToolsArgument();
    for (const field of [
      'writeRoots: trustedWriteRoots,', 'isTrusted: isTrustedForLaunch,', 'approveWrite: approveWriteForAgent,', 'fileWrites,', 'requestBoundary,',
      'contentAssets: delegationContentAssets,', 'writeApprovalAsk: () => currentAutonomy().writeReview,',
    ]) {
      expect(built, field).toContain(field);
    }
    const helper = between('function cliHostFileTools(', '\n}\n');
    // Uses the live effective review choice, retains the User-setting fallback, and refuses when untrusted.
    expect(helper).toContain('    recordCheckpoint,');
    expect(helper).toContain("options.writeApprovalAsk ?? (() => configuredSetting<'none' | 'ask'>('writeApproval', 'none') === 'ask'),");
    expect(helper).toContain('options.isTrusted,');
    expect(helper).toContain('tools.setFileWrites(options.fileWrites);');
    expect(helper).toContain('tools.setRequestBoundary(options.requestBoundary);');
    expect(helper).toContain('tools.setTaskInputResolver(taskInputResolver);');
    expect(helper).toContain('tools.setDocumentRenderer(options.documentRenderer);');
    expect(helper).toContain('tools.setDocumentObserver(options.onDocumentWritten);');
    expect(built).toContain('documentRenderer,');
    expect(built).toContain('onDocumentWritten: (receipt, requestId) => sessionManager.noteDocumentWritten(requestId, receipt),');
    // The shared factory projection retains each route's existing write/execute floors.
    expect(helper).toContain("...(options.mayWrite !== false ? ['write'] : [])");
    expect(helper).toContain("...(options.mayExecute === true ? ['execute'] : [])");
    expect(helper).toContain('options.commandPolicy, undefined, options.requestCommandApproval,');
    expect(source).toContain('const { write: cliMayWrite, execute: cliMayExecute } = hostFileToolCapabilities(scopedConfig, kind, effectiveRoots.restricted);');
    expect(source).toContain("kind !== 'openai-compat' && (cliMayWrite || cliMayExecute)");
    expect(built).toMatch(/mayWrite: cliMayWrite,\s*mayExecute: cliMayExecute,/);
  });

  it('hands them to both CLI routes', () => {
    expect(source).toContain("documentRenderer = new DocumentRenderer(path.join(context.extensionUri.fsPath, 'out', 'content', 'document', 'DocumentRenderWorker.js')");
    const engine = between('const engine: EngineOptions', 'return new OpenAICompatBackend');
    expect(engine).toContain('documentRenderer,');
    expect(engine).toContain('onDocumentWritten: (receipt, requestId) => sessionManager.noteDocumentWritten(requestId, receipt),');
    expect(between('return new CodexBackend(scopedConfig,', 'prepareFileCheckpoint:')).toMatch(/^\s+hostFileTools,$/m);
    expect(source).toContain('claudeDeps.hostFileTools = hostFileTools;');
  });

  it('shows a save\'s own preview on explicit Ask, without restoring an ownership-decision card', () => {
    expect(between('async function requestWriteApproval(', 'function writeDiffPreview('))
      .toContain('const preview = req.preview ?? writeDiffPreview(req);');
    expect(source).not.toContain('async function requestOverwriteDecision(');
  });

  it('keeps the image asset and exact-save originalRef bound to top-level original bytes', () => {
    const adapter = readFileSync(path.join(__dirname, '..', 'host', 'orchestration', 'OrchestrationHostAdapter.ts'), 'utf8');
    const from = adapter.indexOf('for (const attachment of images) {');
    const imageStore = adapter.slice(from, adapter.indexOf('for (const attachment of binaryFiles)', from));
    expect(imageStore).toContain("const bytes = Buffer.from(attachment.dataBase64, 'base64');");
    expect(imageStore).toContain("store.storeImage(bytes, 'user-attachment', attachment.mime)");
    expect(imageStore).toContain('attachment.originalRef = originalRefOf(store, stored.assetId)');
    expect(imageStore).not.toContain('reducedImage');
  });

  it('admits a text attachment from the attachment itself, with its bytes', () => {
    // The turn's sources are built in userTurnSources (moved there from extension.ts with ATTACH-CODEX).
    const adapter = readFileSync(path.join(__dirname, '..', 'host', 'orchestration', 'OrchestrationHostAdapter.ts'), 'utf8');
    expect(source).toContain('await userTurnSources(delegationContentAssets, {');
    const from = adapter.indexOf('const delegationContentSources = await admitDelegationContentSources(');
    expect(from).toBeGreaterThan(-1);
    expect(adapter.slice(from, adapter.indexOf(');', from)))
      // v0.9.99 (I4): images too large to show a model are admitted with the others, so they can be saved too.
      .toMatch(/contextManifestSources,\s*attachmentParts\.textFiles,\s*attachmentParts\.pdfs,[\s\S]*?\[\.\.\.attachmentParts\.images, \.\.\.attachmentParts\.largeImages\],/);
  });
});
