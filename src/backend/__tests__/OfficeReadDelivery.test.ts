import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import * as assets from '../../content/ContentAssetStore';
import { docxInputs, taskDocumentContract, writeTaskDocuments, writeTaskDocx } from '../../__tests__/support/taskDocumentFixture';
import { WorkspaceTools } from '../WorkspaceTools';
import { TaskInputResolver, compileTaskContract } from '../TaskContract';
import { parseTaskDocumentEvidence, READ_TASK_DOCUMENT, taskDocumentTextKey } from '../TaskDocumentRead';
import { ReviewReceiptRegistry, contentDigestOf } from '../ReviewEvidence';

let root: string;
let store: assets.ContentAssetStore;
let resolver: TaskInputResolver;
let tools: WorkspaceTools;
let attemptId: string;
const read = (args: Record<string, unknown> = {}) => tools.run(READ_TASK_DOCUMENT, { input_id: 'doc-2', ...args });

async function beginSnapshot() {
  const raw = taskDocumentContract([docxInputs[2]]);
  const contract = compileTaskContract({ ...raw, inputs: [{ ...raw.inputs[0], freshness: 'dispatch-snapshot' }] }, 'pm').contract!;
  return resolver.beginAttempt(contract, { agentId: 'worker', workspaceRoot: root,
    capabilities: { read: true, write: false, shell: false }, taskScope: 'per-turn', authorizedContentAssetIds: [],
    liveContentAssetIds: [], readyArtifacts: [] }, 'pm');
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'unode-task-docx-'));
  store = new assets.ContentAssetStore();
  await writeTaskDocuments(root);
  resolver = new TaskInputResolver(store, root);
  const contract = compileTaskContract(taskDocumentContract(), 'pm').contract!;
  const { card } = await resolver.beginAttempt(contract, { agentId: 'worker', workspaceRoot: root,
    capabilities: { read: true, write: false, shell: false }, taskScope: 'per-turn', authorizedContentAssetIds: [],
    liveContentAssetIds: [], readyArtifacts: [] }, 'pm');
  expect(card).toBeDefined();
  attemptId = card!.attemptId;
  tools = new WorkspaceTools(
    root, new Set(['read']), 'worker', undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, store,
  );
  tools.setTaskInputResolver(resolver);
  tools.beginTurn();
  tools.setTaskAttempt(card);
});

afterEach(async () => {
  tools?.retire();
  await store?.dispose();
  await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it('credits only the exact derived Word view and digest after delivery', async () => {
  const source = path.join(root, 'views.docx');
  const longLine = Array.from({ length: 240 }, (_, index) => `Term ${index}. `).join('');
  await writeTaskDocx(source, longLine, false, '<w:p><w:ins w:id="1" w:author="Rae"><w:r><w:t>New</w:t></w:r></w:ins></w:p>');
  const attachment = await store.storeBinaryAttachment(await readFile(source), undefined, 'views.docx');
  const contract = compileTaskContract({ ...taskDocumentContract(),
    inputs: [{ input_id: 'word', kind: 'contentAsset', asset_id: attachment.assetId, purpose: 'Review the two views',
      required: true, freshness: 'attempt-start', provenance: { kind: 'user-turn', source_refs: [] }, word_views: ['accepted', 'original'] }],
  }, 'pm').contract!;
  const started = await resolver.beginAttempt(contract, { agentId: 'worker', workspaceRoot: root,
    capabilities: { read: true, write: false, shell: false }, taskScope: 'per-turn', readyArtifacts: [],
    authorizedContentAssetIds: [attachment.assetId], liveContentAssetIds: [attachment.assetId],
    attachmentWordViews: { [attachment.assetId]: ['accepted', 'original'] } }, 'pm');
  expect(started.error).toBeUndefined();
  const card = started.card!;
  tools.setTaskAttempt(card);
  const accepted = 'word#word-accepted';
  const original = 'word#word-original';
  const delivery = () => resolver.reviewDocumentDelivery(card.attemptId);
  const first = await tools.run(READ_TASK_DOCUMENT, { input_id: accepted },
    { receiptBudget: { unit: 'chars', limit: 900, reserved: 0 } });
  expect(first.output).toContain('This document is available in pages.');
  expect(delivery()?.delivered).toBe(0);
  tools.observeTaskDocumentDelivery(first.output);
  expect(delivery()?.delivered).toBe(0);
  const entire = await tools.run(READ_TASK_DOCUMENT, { input_id: original });
  expect(entire.output).not.toContain('This document is available in pages.');
  tools.observeTaskDocumentDelivery(entire.output);
  expect(delivery()).toEqual({ attemptId: card.attemptId, required: 2, delivered: 1 });
  let page = first;
  for (let count = 0; count < 12; count++) {
    const next = /Continue using offset (\d+)(?: and char_offset (\d+))?/.exec(page.output);
    if (!next) break;
    page = await tools.run(READ_TASK_DOCUMENT, { input_id: accepted, offset: Number(next[1]), char_offset: Number(next[2] ?? 0) },
      { receiptBudget: { unit: 'chars', limit: 900, reserved: 0 } });
    expect(page.status).toBe('success');
    tools.observeTaskDocumentDelivery(page.output);
  }
  expect(delivery()?.delivered).toBe(2);

  // Even a confirmed whole range on this input cannot stand in for this rendering's digest.
  const wrongVersion = resolver.taskDocumentSnapshot(card.attemptId, 'worker', original)!.version;
  expect(wrongVersion).not.toBe(resolver.taskDocumentSnapshot(card.attemptId, 'worker', accepted)!.version);
  const registry = new ReviewReceiptRegistry();
  const receipt = registry.issueRead({ path: 'views.docx', pathAliases: [], startLine: 1, endLine: 2, contentDigest: wrongVersion, coverage: 'complete' }, true)!;
  const isolated = await resolver.beginAttempt({ ...contract, contractId: contract.contractId + '-isolated' }, {
    agentId: 'worker', workspaceRoot: root, capabilities: { read: true, write: false, shell: false },
    taskScope: 'per-turn', readyArtifacts: [], authorizedContentAssetIds: [attachment.assetId], liveContentAssetIds: [attachment.assetId],
    attachmentWordViews: { [attachment.assetId]: ['accepted', 'original'] },
  }, 'pm');
  const isolatedId = isolated.card!.attemptId;
  const isolatedReads = resolver.taskDocumentReads(isolatedId, 'worker')!;
  isolatedReads.encounter(accepted, wrongVersion);
  isolatedReads.prepare('wrong rendering', { reference: isolatedReads.reference()!, inputId: accepted, version: wrongVersion, total: 2,
    receipt, coverageLimits: [], current: () => true, checkReceipt: () => registry.confirmReadDelivery(receipt) });
  isolatedReads.deliver('wrong rendering');
  expect(resolver.taskDocumentEvidence(isolatedId, '')?.inputs.find(input => input.inputId === accepted)?.status).toBe('Read');
  expect(resolver.reviewDocumentDelivery(isolatedId)?.delivered).toBe(0);

  const pending = await tools.run(READ_TASK_DOCUMENT, { input_id: accepted });
  expect(pending.status).toBe('success');
  vi.spyOn(store, 'userAttachmentIdentity').mockReturnValue(undefined);
  tools.observeTaskDocumentDelivery(pending.output);
  expect(delivery()?.delivered).toBe(0);
  expect((await tools.run(READ_TASK_DOCUMENT, { input_id: original })).status).toBe('failed');
});

it('keeps usable Word copy text when the selected view omits unsupported content', async () => {
  const source = path.join(root, 'partial.docx');
  await writeTaskDocx(source, 'Usable body text', false, '<w:altChunk/>');
  const attachment = await store.storeBinaryAttachment(await readFile(source), undefined, 'partial.docx');
  const contract = compileTaskContract({ ...taskDocumentContract(),
    inputs: [{ input_id: 'partial', kind: 'contentAsset', asset_id: attachment.assetId, purpose: 'Read the available text',
      required: true, freshness: 'attempt-start', provenance: { kind: 'user-turn', source_refs: [] }, word_views: ['accepted'] }],
  }, 'pm').contract!;
  const { card } = await resolver.beginAttempt(contract, { agentId: 'worker', workspaceRoot: root,
    capabilities: { read: true, write: false, shell: false }, taskScope: 'per-turn', readyArtifacts: [],
    authorizedContentAssetIds: [attachment.assetId], liveContentAssetIds: [attachment.assetId],
    attachmentWordViews: { [attachment.assetId]: ['accepted'] } }, 'pm');
  tools.setTaskAttempt(card);
  const result = await tools.run(READ_TASK_DOCUMENT, { input_id: 'partial#word-accepted' });
  expect(result.output).toContain('Usable body text');
  expect(result.output).toContain('Some document content may be missing.');
  tools.observeTaskDocumentDelivery(result.output);
  expect(resolver.reviewDocumentDelivery(card!.attemptId)?.delivered).toBe(0);
});

describe('task document read delivery', () => {
  it.each([
    { name: 'a blank document', suffix: '', otherParts: false, snapshot: false,
      expected: 'The document has no extractable body text.' },
    { name: 'a blank body with comments and a header', suffix: '', otherParts: true, snapshot: false,
      expected: 'The document has no extractable body text.' },
    { name: 'a malformed body with comments and a header', suffix: '<w:p>', otherParts: true, snapshot: false,
      expected: 'The document has no extractable body text. The main Word XML is malformed. Text at and after the first XML error may be missing.' },
    { name: 'a malformed dispatch snapshot', suffix: '<w:p>', otherParts: true, snapshot: true,
      expected: 'The document has no extractable body text. The main Word XML is malformed. Text at and after the first XML error may be missing.' },
  ])('explains $name using only body coverage', async ({ suffix, otherParts, snapshot, expected }) => {
    const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    const zip = new JSZip();
    zip.file('word/document.xml', `<w:document xmlns:w="${word}"><w:body><w:p/>${suffix}</w:body></w:document>`);
    if (otherParts) {
      zip.file('word/comments.xml', `<w:comments xmlns:w="${word}"><w:comment w:id="0"/></w:comments>`);
      zip.file('word/header1.xml', `<w:hdr xmlns:w="${word}"/>`);
    }
    await writeFile(path.join(root, docxInputs[2]), await zip.generateAsync({ type: 'nodebuffer' }));
    if (snapshot) {
      const { card } = await beginSnapshot();
      expect(card).toBeDefined();
      tools.setTaskAttempt(card);
    }
    const result = await read({ input_id: snapshot ? 'doc-0' : 'doc-2' });
    expect(result.status).toBe('failed');
    expect(result.output).toBe(`No text was returned for this input. ${expected}`);
  });

  it('preserves empty cells, nested rows and text after a table in the accepted Word body', async () => {
    const p = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const cell = (xml: string) => `<w:tc>${xml}</w:tc>`;
    const row = (xml: string) => `<w:tr>${xml}</w:tr>`;
    const nested = `<w:tbl>${row(cell(p('Nested')) + cell(p('Value')))}</w:tbl>`;
    const table = `<w:tbl>${row(cell(p('First')) + cell('<w:tcPr/><w:p/>'))}
      ${row(cell(p('Left')) + cell('<w:p w:rsidR="0123"/>') + cell(nested + p('Right')))}</w:tbl>`;
    const file = path.join(root, docxInputs[2]);
    await writeTaskDocx(file, 'Before', false, table + p('After the table') + p('Clause 9'));
    const result = await read();
    expect(result.status).toBe('success');
    for (const text of ['First\t', 'Left\t\tNested\tValue Right', 'After the table', 'Clause 9']) {
      expect(result.output, JSON.stringify(result.output)).toContain(text);
    }
  });

  it('keeps complete delivered evidence when a later read needs access or fails', async () => {
    tools.observeTaskDocumentDelivery((await read()).output);
    const scoped = path.join(root, 'scoped');
    await mkdir(scoped);
    tools.setTurnWorkspaceAccess({ pathBase: root, readRoots: [scoped], writeRoots: [] });
    expect((await read()).status).toBe('refused');
    expect(resolver.taskDocumentEvidence(attemptId, '')?.inputs[2].status).toBe('Read');
    tools.setTurnWorkspaceAccess({ pathBase: root, readRoots: [root], writeRoots: [] });
    await rm(path.join(root, docxInputs[2]));
    expect((await read()).status).toBe('failed');
    expect(resolver.taskDocumentEvidence(attemptId, '')?.inputs[2].status).toBe('Read');
    expect(resolver.requiredInputReadSummary(attemptId)?.requiredInputReadNotObservedCount).toBe(2);
  });

  it('names the task page limit without spending another review receipt', async () => {
    const reads = resolver.taskDocumentReads(attemptId, 'worker')!;
    for (let page = 0; page < 256; page++) expect(reads.reference()).toBeDefined();
    const issue = vi.spyOn(resolver.liveReviewReceipts(attemptId, 'worker')!, 'issueRead');
    const result = await read();
    expect(result.status).toBe('success');
    expect(result.output).toContain('256 document page references');
    expect(issue).not.toHaveBeenCalled();
  });

  it('retains the existing oversize recovery instructions for read_file', async () => {
    vi.spyOn(assets, 'hostReadMemoryBudget').mockReturnValue(1);
    const result = await tools.run('read_file', { path: docxInputs[2] });
    expect(result.status).toBe('failed');
    expect(result.output).toContain('Split the file, or read a smaller copy of it.');
  });

  it('preserves Word snapshot notices and keeps the numbered snapshot body stable', async () => {
    const file = path.join(root, docxInputs[2]);
    await writeTaskDocx(file, 'Snapshot body', false,
      '<w:p><w:ins w:id="1"><w:r><w:t>Inserted clause</w:t></w:r></w:ins>'
      + '<w:commentRangeStart w:id="0"/><w:r><w:t>Commented text</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p>');
    const { card } = await beginSnapshot();
    const legacy = await store.readWholeText(card!.grants[0].resolvedContentAssetId!);
    expect(legacy).toEqual({ text: expect.stringContaining('[DOCX notice] This file contains tracked changes.') });
    expect(legacy).toEqual({ text: expect.stringContaining('[DOCX notice] This file contains comments.') });
    tools.setTaskAttempt(card);
    await writeTaskDocx(file, 'Later source');
    const page = await read({ input_id: 'doc-0' });
    expect(page.status, page.output).toBe('success');
    expect(page.output).toContain('Inserted clause');
    expect(page.output).toContain('Comments are not included in the numbered text.');
    expect(page.output).not.toMatch(/Later source|\[DOCX notice\]/);
  });

  it('keeps the existing text fallback for a required dispatch snapshot named .docx', async () => {
    await writeFile(path.join(root, docxInputs[2]), 'Plain text fixture');
    const { card } = await beginSnapshot();
    expect(card).toBeDefined();
    expect(await store.readWholeText(card!.grants[0].resolvedContentAssetId!)).toEqual({ text: 'Plain text fixture' });
    tools.setTaskAttempt(card);
    await writeFile(path.join(root, docxInputs[2]), 'Edited after dispatch');
    const page = await read({ input_id: 'doc-0' });
    expect(page.status, page.output).toBe('success');
    expect(page.output).toContain('Plain text fixture');
    expect(page.output).not.toContain('Edited after dispatch');
    tools.observeTaskDocumentDelivery(page.output);
    expect(resolver.taskDocumentEvidence(card!.attemptId, '')?.inputs[0].status).toBe('Read');
  });

  it('requires a joined complete numbered page and checks citations against its delivered range', async () => {
    const page = await read({ limit: 1 });
    expect(page.status).toBe('success');
    expect(page.output).toContain('Schedule 1');
    const registry = resolver.liveReviewReceipts(attemptId, 'worker')!;
    const cite = '[[D1:1-1]] [[D1:1-2]]';
    expect(registry.read('R1')).toBeUndefined();
    expect(resolver.requiredInputReadSummary(attemptId)?.requiredInputReadNotObservedCount).toBe(3);
    tools.observeTaskDocumentDelivery(page.output.slice(0, -1));
    expect(resolver.taskDocumentEvidence(attemptId, cite)).toMatchObject({ citations: [], inputs: [
      { status: 'Read not recorded' }, { status: 'Read not recorded' }, { status: 'Read not confirmed', versions: [] },
    ] });
    tools.observeTaskDocumentDelivery(page.output);
    tools.observeTaskDocumentDelivery(page.output);
    const repeated = await read({ limit: 1 });
    expect(repeated.output).not.toBe(page.output);
    tools.observeTaskDocumentDelivery(repeated.output);
    const reviewed = resolver.taskDocumentEvidence(attemptId, cite)!;
    expect(registry.read('R1')).toBeDefined();
    expect(reviewed.inputs[2]).toMatchObject({ status: 'Partly read', versions: [{ ranges: [{ first: 1, last: 1 }] }] });
    expect(reviewed.citations).toEqual([{ inputId: 'doc-2', label: docxInputs[2], version: reviewed.inputs[2].versions[0].version, first: 1, last: 1 }]);
    expect(parseTaskDocumentEvidence(JSON.parse(JSON.stringify(reviewed)), label => label)).toEqual(reviewed);
    const rest = await read({ offset: 1 });
    expect(rest.output).toContain('Currency\t¥ 円');
    expect(rest.output).toContain('¥ 円');
    expect(rest.output).toContain('Headers, footers, footnotes and endnotes are not included in the numbered text.');
    expect(rest.output).not.toContain('Unrepresented header');
    tools.observeTaskDocumentDelivery(rest.output);
    expect(resolver.taskDocumentEvidence(attemptId, '')?.inputs[2].status).toBe('Read');
  });

  it('keeps earlier delivered ranges after a source change and requires a new first page', async () => {
    const first = await read({ limit: 1 });
    tools.observeTaskDocumentDelivery(first.output);
    await writeTaskDocx(path.join(root, docxInputs[2]), 'Changed schedule', true);
    expect((await read({ offset: 1 })).output).toContain('This file changed');
    expect(resolver.taskDocumentEvidence(attemptId, '')?.inputs[2].status).toBe('Changed during reading');
    expect((await read({ offset: 1 })).output).toContain('This file changed');
    tools.observeTaskDocumentDelivery((await read({ limit: 1 })).output);
    const input = resolver.taskDocumentEvidence(attemptId, '[[D1:1-1]]')!.inputs[2];
    expect(input.versions).toHaveLength(2);
    expect(input.versions.map(version => version.ranges)).toEqual([[{ first: 1, last: 1 }], [{ first: 1, last: 1 }]]);
  });

  it('counts only the delivered version of a required review input', async () => {
    const unchanged = await read({ input_id: 'doc-0' });
    tools.observeTaskDocumentDelivery(unchanged.output);
    const first = await read({ limit: 1 });
    tools.observeTaskDocumentDelivery(first.output);
    expect(resolver.reviewDocumentDelivery(attemptId)).toEqual({ attemptId, required: 3, delivered: 1 });

    await writeTaskDocx(path.join(root, docxInputs[2]), 'Complete but different version');
    const replaced = await read();
    expect(replaced.status).toBe('success');
    tools.observeTaskDocumentDelivery(replaced.output);
    expect(resolver.taskDocumentEvidence(attemptId, '')?.inputs[2].status).toBe('Read');
    expect(resolver.reviewDocumentDelivery(attemptId)).toEqual({ attemptId, required: 3, delivered: 1 });
  });

  it('rejects an arbitrary path, invalid offset, empty body and corrupt package without delivered ranges', async () => {
    expect((await read({ input_id: path.join(root, docxInputs[0]) })).status).toBe('refused');
    expect((await read({ path: path.join(root, docxInputs[0]) })).status).toBe('refused');
    expect((await read({ offset: 99 })).output).toContain('beyond');
    await writeTaskDocx(path.join(root, docxInputs[2]), '');
    expect((await read()).status).toBe('failed');
    await writeTaskDocx(path.join(root, docxInputs[2]), '', false, '<w:p><w:p>');
    const malformed = await read();
    expect(malformed.status).toBe('failed');
    expect(malformed.output).toContain('The main Word XML is malformed.');
    await writeFile(path.join(root, docxInputs[2]), Buffer.from([0x50, 0x4b, 3, 4]));
    expect((await read()).status).toBe('failed');
    const scoped = path.join(root, 'scoped');
    await mkdir(scoped);
    tools.setTurnWorkspaceAccess({ pathBase: root, readRoots: [scoped], writeRoots: [] });
    expect((await read()).status).toBe('refused');
    expect(resolver.taskDocumentEvidence(attemptId, '')?.inputs.every(input => !input.versions.length)).toBe(true);
  });

  it('loses its lease if the attempt ends during extraction', async () => {
    const actual = assets.extractWorkspaceDocument;
    vi.spyOn(assets, 'extractWorkspaceDocument').mockImplementationOnce(async (...args) => {
      const result = await actual(...args);
      resolver.endAttempt(attemptId, 'cancelled');
      return result;
    });
    const result = await read();
    expect(result.status).not.toBe('success');
    expect(result.output).not.toContain('¥ 円');
    tools.observeTaskDocumentDelivery(result.output);
    expect(resolver.taskDocumentEvidence(attemptId, '')?.inputs[2].versions).toEqual([]);
  });

  it('discards text when read scope is revoked during extraction', async () => {
    const scoped = path.join(root, 'scoped');
    await mkdir(scoped);
    const actual = assets.extractWorkspaceDocument;
    vi.spyOn(assets, 'extractWorkspaceDocument').mockImplementationOnce(async (...args) => {
      const result = await actual(...args);
      tools.setTurnWorkspaceAccess({ pathBase: root, readRoots: [scoped], writeRoots: [] });
      return result;
    });
    const result = await read();
    expect(result.status).toBe('refused');
    expect(result.output).not.toContain('¥ 円');
    expect(resolver.taskDocumentEvidence(attemptId, '')?.inputs[2].versions).toEqual([]);
  });

  it('reports a missing conversation reader without applying new access or inventing a read', () => {
    expect(tools.describeTaskDocumentRoute()).toContain('No text was returned for this input. The task document reader is unavailable in this conversation.');
    expect(resolver.taskDocumentEvidence(attemptId, '')?.inputs.map(input => input.status)).toEqual([
      'Could not read', 'Could not read', 'Could not read',
    ]);
    expect(resolver.requiredInputReadSummary(attemptId)?.requiredInputReadNotObservedCount).toBe(3);
  });

  it('cannot use a prepared review receipt after a registry reset', () => {
    const registry = new ReviewReceiptRegistry();
    const receipt = registry.issueRead({ path: 'source', pathAliases: [], startLine: 1, endLine: 1,
      contentDigest: contentDigestOf(Buffer.from('synthetic')), coverage: 'complete' }, true)!;
    expect(registry.readReceipts()).toEqual([]);
    registry.reset();
    expect(registry.confirmReadDelivery(receipt)).toBe(false);
    expect(registry.read('R1')).toBeUndefined();
  });
});
