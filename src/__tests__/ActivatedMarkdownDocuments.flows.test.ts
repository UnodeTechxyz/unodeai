import { readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { WorkspaceTools } from '../backend/WorkspaceTools';
import { documentRouteRenderer } from '../backend/__tests__/documentRouteFixtures';
import { removeTemporaryFolders } from '../backend/__tests__/pathSafetyFixtures';
import { agent, installActivatedExtension, replies, scripts, workspace, sibling } from './support/activatedHarness';
import type { ChatToolActivity } from '../views/chatToolHistory';
import { OrchestrationHostAdapter } from '../host/orchestration/OrchestrationHostAdapter';

const host = await vi.hoisted(async () => (await import('./support/activatedVscode')).createActivatedHost());
const openDocument = vi.hoisted(() => vi.fn(async () => { throw new Error('Unexpected document opener'); }));
vi.mock('vscode', async () => (await import('./support/activatedVscode')).activatedVscodeModule(host));
vi.mock('../host/postWriteDiagnosticsSettle', () => ({ POST_WRITE_DIAGNOSTICS_SETTLE_MS: 0 }));
vi.mock('../host/systemDocumentOpener', async importOriginal => ({
  ...await importOriginal<typeof import('../host/systemDocumentOpener')>(),
  startDocumentOpener: openDocument,
}));

let renderer: Awaited<ReturnType<typeof documentRouteRenderer>>;
let ready: Parameters<Parameters<typeof installActivatedExtension>[1]>[0];
const entering = new Set<string>();
const actualSet = WorkspaceTools.prototype.setDocumentRenderer;
const actualRun = WorkspaceTools.prototype.run;
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const delayFor = (file: string) => file.includes('-60.') ? 60 : 0;
beforeAll(async () => { renderer = await documentRouteRenderer('中文•'); });
afterAll(removeTemporaryFolders);
vi.spyOn(WorkspaceTools.prototype, 'setDocumentRenderer').mockImplementation(function (this: WorkspaceTools, configured) {
  actualSet.call(this, configured && { render: async (request, signal, ...rest) => {
    entering.add(request.path);
    const delay = delayFor(request.path);
    if (delay) await pause(delay);
    if (request.path.startsWith('stop-') && !signal.aborted) {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    }
    return renderer.render(request, signal, ...rest);
  } });
});
vi.spyOn(WorkspaceTools.prototype, 'run').mockImplementation(async function (this: WorkspaceTools, name, args, ...rest) {
  const result = await actualRun.call(this, name, args, ...rest);
  const file = args?.path;
  if (name === 'write_document' && typeof file === 'string' && !entering.has(file) && delayFor(file)) await pause(60);
  return result;
});
installActivatedExtension(host, current => { ready = current; }, { agents: [agent('senior-dev', 'dev', 'Dev', 'dev-model')] });

const input = (file: string, markdown: string, draft?: string, final?: boolean) => ({
  schema_version: 1, path: file, format: file.endsWith('.pdf') ? 'pdf' : 'docx', template: 'report-v1',
  document: { language: 'zh-Hant', markdown }, ...(draft ? { draft, final } : {}),
});
const call = (args: ReturnType<typeof input>) => ({ name: 'write_document', args });
const cards = (): ChatToolActivity[] => (ready.chatProvider as { loadTools(id: string): ChatToolActivity[] })
  .loadTools('dev').filter(entry => entry.name === 'write_document');
const findText = (node: any, text: string): any => node?.textContent === text ? node
  : node?.children?.map((child: any) => findText(child, text)).find(Boolean);
const toolNodes = (node: any): any[] => (node?.className?.startsWith('tool-card ') ? [node]
  : node?.children?.flatMap(toolNodes) ?? []);

async function attempt(message: string, calls: ReturnType<typeof call>[]) {
  const previous = new Set(cards().map(card => card.id));
  let sent = false;
  scripts.set('dev-model', () => {
    if (sent) return { text: message + ' complete.' };
    sent = true;
    return { calls };
  });
  await ready.screen.select('dev');
  await ready.screen.send(message);
  return async (check: (results: ChatToolActivity[]) => void, stopped = false) => {
    await vi.waitFor(async () => {
      await ready.screen.pump();
      const results = cards().filter(card => !previous.has(card.id) && card.phase === 'result');
      expect(results).toHaveLength(calls.length);
      check(results);
      if (!stopped) expect(replies('dev')).toContain(message + ' complete.');
    }, { timeout: 10_000 });
  };
}

it.each([0, 60])('writes a draft across calls as Word and writes a mixed-language PDF (%i ms edge delay)', async delay => {
  const word = 'draft-' + delay + '.docx';
  const pdf = 'mixed-' + delay + '.pdf';
  const draft = 'draft-' + delay;
  const start = await attempt('Start ' + draft, [call(input(word, '# 中文\r\n\r\n\x60\x60\x60txt\r\none', draft))]);
  await start(results => expect(results[0].documentCard).toEqual({ state: 'draft' }));
  const save = await attempt('Finalize ' + draft, [
    call(input(word, 'two\r\n\x60\x60\x60', draft, true)), call(input(word, '', draft, true)), call(input(pdf, '# 中文\r\n\r\nHello')),
  ]);
  await save(results => {
    const written = results.filter(result => result.documentCard?.state === 'saved');
    expect(written.map(result => result.documentCard)).toMatchObject([
      { receipt: { path: word, format: 'docx' } }, { receipt: { path: pdf, format: 'pdf' } },
    ]);
    expect(results.find(result => result.detail?.includes('already saved'))).toBeDefined();
  });
  const zip = await JSZip.loadAsync(await readFile(path.join(workspace, word)));
  const xml = await zip.file('word/document.xml')!.async('string');
  expect(xml).toMatch(/one<\/w:t><w:br\/><w:t xml:space="preserve">two/);
  const reader = await getDocument({ data: Uint8Array.from(await readFile(path.join(workspace, pdf))), useSystemFonts: false }).promise;
  try {
    const { items } = await (await reader.getPage(1)).getTextContent();
    expect(items.map(item => 'str' in item ? item.str : '').join('')).toContain('中文');
  } finally { await reader.destroy(); }

  // The saved card sends its receipt id. Removing the saved file exercises the unavailable response without an opener.
  await unlink(path.join(workspace, word));
  const page = ready.screen.page();
  const nodes = () => toolNodes(page.elements.get('transcript'));
  const savedNode = () => nodes().find(node => findText(node, word) && findText(node, 'Word document saved'));
  await vi.waitFor(async () => {
    await ready.screen.pump();
    expect(savedNode()).toBeDefined();
  }, { timeout: 10_000 });
  const previousUnavailable = nodes().filter(node => findText(node, 'File unavailable')).length;
  const button = findText(savedNode(), 'Open file');
  expect(button).toBeDefined();
  page.dispatchElementEvent(button, 'click');
  await vi.waitFor(async () => {
    await ready.screen.pump();
    expect(nodes().filter(node => findText(node, 'The saved file is no longer at that location.'))).toHaveLength(previousUnavailable + 1);
    expect(savedNode()).toBeUndefined();
  }, { timeout: 10_000 });
  expect(openDocument).not.toHaveBeenCalled();
});

it.each([0, 60])('D3 B3 rejects unsupported final input and saves the corrected draft (%i ms result delay)', async delay => {
  const file = 'invalid-' + delay + '.docx';
  const draft = 'invalid-' + delay;
  const outside = path.join(sibling, 'outside-' + delay + '.docx');
  const start = await attempt('Prepare ' + draft, [call(input(file, 'Good', draft))]);
  await start(results => expect(results[0].documentCard?.state).toBe('draft'));
  const reject = await attempt('Finish ' + draft, [call(input(file, '![image](target)', draft, true)),
    call(input(file, '', draft, true)), call(input(outside, 'Outside'))]);
  await reject(results => {
    expect(results[0].documentCard).toMatchObject({ state: 'invalid', lines: [expect.stringContaining('Line 2, column 1')] });
    expect(results[1].documentCard).toMatchObject({ state: 'saved', receipt: { path: file } });
    expect(results[2].outcome?.status).toBe('refused');
  });
  expect(entering.has(file)).toBe(true);
  expect(entering.has(outside)).toBe(false);
  const zip = await JSZip.loadAsync(await readFile(path.join(workspace, file)));
  const xml = await zip.file('word/document.xml')!.async('string');
  expect(xml).toContain('Good');
  expect(xml).not.toContain('image');
  await expect(stat(outside)).rejects.toMatchObject({ code: 'ENOENT' });
  const page = ready.screen.page();
  const details = toolNodes(page.elements.get('transcript')).map(node => findText(node, 'Show details')).filter(Boolean).at(-1);
  expect(details).toBeDefined();
  expect(details.title).toBe('Show the lines that need to change.');
  page.dispatchElementEvent(details, 'click');
  expect(details.textContent).toBe('Hide details');
  page.dispatchElementEvent(details, 'click');
  expect(details.textContent).toBe('Show details');
});

it('D3 B8 locates a PDF layout refusal in the authored Markdown', async () => {
  const file = 'layout-refusal.pdf';
  const finish = await attempt('Check Markdown PDF layout', [call(input(file, '# Intro\r\n\r\nHello **🙂**'))]);
  await finish(results => expect(results[0].documentCard).toMatchObject({
    state: 'invalid', lines: [expect.stringMatching(/^Line 3, column 9 .*U\+1F642/)],
  }));
  expect(entering.has(file)).toBe(false);
});

it('D3 F4 gives a next step when opening a saved document rejects unexpectedly', async () => {
  const file = 'open-failure.docx';
  const finish = await attempt('Write a document to reopen', [call(input(file, 'Intro'))]);
  await finish(results => expect(results[0].documentCard).toMatchObject({ state: 'saved', receipt: { path: file } }));
  const page = ready.screen.page();
  const savedNode = () => toolNodes(page.elements.get('transcript')).find(node => findText(node, file) && findText(node, 'Word document saved'));
  const open = vi.spyOn(OrchestrationHostAdapter.prototype, 'openRecordedWorkspaceFile').mockRejectedValueOnce(new Error('Synthetic adapter failure'));
  try {
    const button = findText(savedNode(), 'Open file');
    expect(button).toBeDefined();
    page.dispatchElementEvent(button, 'click');
    await vi.waitFor(async () => {
      await ready.screen.pump();
      const warning = host.warnings.find(value => value.includes('UnodeAi could not open the saved document.'));
      expect(warning).toContain('Open the saved file from your file manager.');
    });
    expect(savedNode()).toBeDefined();
    expect(openDocument).not.toHaveBeenCalled();
  } finally { open.mockRestore(); }
});

it.each([0, 60])('stops at the renderer for the current attempt before a file receipt (%i ms renderer delay)', async delay => {
  const file = 'stop-' + delay + '.docx';
  const finish = await attempt('Stop ' + file, [call(input(file, '# Test\n\n中文'))]);
  await vi.waitFor(() => expect(entering.has(file)).toBe(true), { timeout: 10_000 });
  await ready.screen.stop();
  await finish(results => expect(results[0].documentCard?.state).not.toBe('saved'), true);
  await expect(stat(path.join(workspace, file))).rejects.toMatchObject({ code: 'ENOENT' });
});
