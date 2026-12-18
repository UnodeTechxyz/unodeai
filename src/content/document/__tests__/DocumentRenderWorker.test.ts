import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import JSZip from 'jszip';
import type { WorkbookBindingInput } from '../../WorkbookBinding';
import { WorkbookTableWriter } from '../../WorkbookTable';
import { DocumentRenderer } from '../DocumentRenderer';
import { validateDocumentRequest } from '../DocumentValidation';
import { financialGrid, financialTable, financialValues, tableFitFont } from './tableFitFixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const port = vi.hoisted(() => ({ once: vi.fn(), on: vi.fn(), off: vi.fn(), postMessage: vi.fn(), close: vi.fn() }));
vi.mock('node:worker_threads', () => ({ parentPort: port }));

beforeEach(() => { vi.resetModules(); vi.clearAllMocks(); });

async function renderPdf(text: string, language = 'en', jobId = 'pdf-admission') {
  // Import the real worker entry and invoke its actual one-shot message handler; do not duplicate its error ordering.
  await import('../DocumentRenderWorker');
  expect(port.once).toHaveBeenCalledOnce();
  expect(port.once.mock.calls[0][0]).toBe('message');
  const onMessage = port.once.mock.calls[0][1] as (job: unknown) => Promise<void>;
  port.postMessage.mockImplementation(message => {
    if (message?.kind === 'font-read') {
      const listener = port.on.mock.calls.at(-1)![1];
      listener({ kind: 'font-data', jobId, requestId: message.requestId, sources: [], done: true });
    }
  });
  await onMessage({ jobId, format: 'pdf', template: 'report-v1',
    document: { title: 'Proof', language, blocks: [{ type: 'paragraph', content: [{ text }] }] } });
  const replies = port.postMessage.mock.calls.filter(([value]) => value.ok !== undefined);
  expect(replies).toHaveLength(1);
  expect(port.close).toHaveBeenCalledOnce();
  return replies[0][0];
}

describe('PDF admission ordering at the real document worker boundary', () => {
  it.each(['\u1019\u103c\u1014\u103a\u1019\u102c', 'abc\u202e'])('reports unsupported layout before the closed font path for %j', async text => {
    expect(await renderPdf(text)).toEqual({ jobId: 'pdf-admission', ok: false, code: 'unsupported-text-layout' });
  });
  it.each(['\u0395\u03bb\u03bb\u03b7\u03bd\u03b9\u03ba\u03ac', '\u041a\u0438\u0440\u0438\u043b\u043b\u0438\u0446\u0430'])('admits simple LTR letters before asking for a font: %j', async text => {
    expect(await renderPdf(text)).toEqual({ jobId: 'pdf-admission', ok: false, code: 'font-unavailable' });
  });
  it('reports a missing Han region before the closed font path', async () => {
    expect(await renderPdf('\u5408\u540c', 'und')).toEqual({ jobId: 'pdf-admission', ok: false, code: 'document-language-required' });
  });
  it('reports font-unavailable when the host supplies no fonts rather than producing DOCX or bytes', async () => {
    expect(await renderPdf('English 123 / fran\u00e7ais')).toEqual({ jobId: 'pdf-admission', ok: false, code: 'font-unavailable' });
  });
  it('rejects invalid job identity before layout admission', async () => {
    expect(await renderPdf('\u0395\u03bb\u03bb\u03b7\u03bd\u03b9\u03ba\u03ac', 'en', '')).toEqual({ jobId: '', ok: false, code: 'invalid-input' });
  });
});

async function invokeDocxJob(document: unknown, respond: (message: any) => unknown) {
  await import('../DocumentRenderWorker');
  const jobId = 'docx-metrics';
  port.postMessage.mockImplementation(message => {
    if (message.kind === 'font-read') port.on.mock.calls.at(-1)![1]({ kind: 'font-data', jobId,
      requestId: message.requestId, done: true, sources: [], ...respond(message) as object });
  });
  await port.once.mock.calls[0][1]({ jobId, format: 'docx', template: 'report-v1', document });
  expect(port.close).toHaveBeenCalledOnce();
  return port.postMessage.mock.calls.at(-1)![0];
}

it('falls back to the original Word grid for missing metrics and preserves the supplied values', async () => {
  const reply = await invokeDocxJob({ language: 'zh-Hans', blocks: [financialTable] }, () => ({}));
  expect(reply).toMatchObject({ ok: true, stats: { format: 'docx' } });
  expect(reply).not.toHaveProperty('fontPlan');
  const zip = await JSZip.loadAsync(reply.bytes);
  const xml = await zip.file('word/document.xml')!.async('string');
  const grid = [...xml.matchAll(/<w:gridCol w:w="(\d+)"\/>/g)].map(match => Number(match[1]));
  expect(grid).toEqual([1289, 1289, 1289, 1289, 1289, 1289, 1292]);
  expect(xml).toContain(financialValues[0]);
  expect(xml).not.toContain('<w:sz');
});

it('keeps a DOCX-only script editable when PDF metric admission cannot measure it', async () => {
  const script = '\u0645\u0631\u062d\u0628\u0627';
  const reply = await invokeDocxJob({ language: 'ar', blocks: [{ type: 'table', headers: [script], rows: [[script]] }] }, () => ({}));
  expect(reply).toMatchObject({ ok: true });
  expect(port.postMessage.mock.calls.some(([message]) => message.kind === 'font-read')).toBe(false);
  const zip = await JSZip.loadAsync(reply.bytes);
  expect(await zip.file('word/document.xml')!.async('string')).toContain(script);
});

it.each([
  ['wrong request ID', { requestId: 20 }, 'font-resource-invalid'],
  ['malformed payload', { sources: [null] }, 'font-resource-invalid'],
  ['changed font snapshot', { sources: [{ ...tableFitFont('bold'), id: 'bold', sha256: '0'.repeat(64) }] }, 'font-resource-changed'],
])('rejects %s instead of treating it as unavailable DOCX metrics', async (_name, response, code) => {
  expect(await invokeDocxJob({ language: 'zh-Hans', blocks: [financialTable] }, () => response)).toMatchObject({ ok: false, code });
});

it('brokers actual synthetic font snapshots and fits a Word row added by workbook binding', async () => {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'unode-docx-table-fit-'));
  try {
    const tableDirectory = join(directory, 'table');
    await mkdir(tableDirectory);
    const fields = ['label', 'one', 'two', 'three', 'four', 'five', 'total'];
    const writer = new WorkbookTableWriter(tableDirectory, fields);
    let table;
    try {
      writer.append({ cells: Object.fromEntries(fields.map((field, index) => [field,
        { kind: 'string', text: financialTable.rows[0][index] }])), repeat: 1 });
      table = writer.info('table');
    } finally { writer.close(); }
    const transformationRef = 'transformation-12345678-1234-4567-89ab-123456789abc';
    const bindings = [{ directory, transformationRef, bytes: 100, dataRef: 'data-test', manifest: { table,
      source_reads: [{ snapshot_ref: 'workbook-12345678-1234-4567-89ab-123456789abc', source_sha256: 'a'.repeat(64) }] },
    }] as WorkbookBindingInput[];
    const input = validateDocumentRequest({ schema_version: 1, path: 'bound.docx', format: 'docx', template: 'report-v1', document: {
      language: 'zh-Hans', blocks: [
        { type: 'paragraph', content: [{ text: 'Context', language: 'de' }] },
        { type: 'table', headers: ['Label', ...financialTable.headers.slice(1)].map(text => [{ text, language: 'en' }]),
          rows: [fields.map(() => [{ text: 'X', language: 'en' }])] },
      ],
    }, source_bindings: [{ block_index: 1, target: { row: 2, column: 1 }, data_from: { transformation_ref: transformationRef, fields } }] });
    for (const style of ['bold', 'regular'] as const) {
      await writeFile(join(directory, style + '.ttf'), new Uint8Array(tableFitFont(style).bytes));
    }

    await import('../DocumentRenderWorker');
    const worker = Object.assign(new EventEmitter(), {
      postMessage(message: any, transfer?: ArrayBuffer[]) {
        const value = structuredClone(message, { transfer });
        if (value.kind === 'font-data') queueMicrotask(() => port.on.mock.calls.at(-1)![1](value));
        else queueMicrotask(() => { void port.once.mock.calls[0][1](value); });
      },
      terminate: vi.fn(async () => { worker.emit('exit', 1); return 1; }),
    });
    port.postMessage.mockImplementation((message, transfer) => {
      const value = structuredClone(message, { transfer });
      queueMicrotask(() => worker.emit('message', value));
    });
    port.close.mockImplementation(() => queueMicrotask(() => worker.emit('exit', 0)));
    const candidates = vi.fn((_language: string, style: 'regular' | 'bold') =>
      [{ file: join(directory, style + '.ttf'), family: 'UnodeTest', style }]);
    const host = new DocumentRenderer('unused', () => worker, { forbiddenRoots: () => [], candidates });
    const { bytes, stats } = await host.render(input, new AbortController().signal, () => true, bindings);
    expect(candidates.mock.calls).toEqual([['en', 'bold'], ['en', 'regular'], ['zh-Hans', 'regular']]);
    expect(port.postMessage.mock.calls.filter(([message]) => message.kind === 'font-read')
      .map(([message]) => [message.language, message.style])).toEqual(candidates.mock.calls);
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(stats.dataBindings).toMatchObject([{ rows: 1, cells: 7, output: { status: 'passed', compared_cells: 7 } }]);
    const zip = await JSZip.loadAsync(bytes);
    const xml = await zip.file('word/document.xml')!.async('string');
    expect([...xml.matchAll(/<w:gridCol w:w="(\d+)"\/>/g)].map(match => Number(match[1]))).toEqual(financialGrid);
    expect(xml).toContain('<w:lang w:val="zh-Hans" w:eastAsia="zh-Hans"/><w:sz w:val="19"/><w:szCs w:val="19"/>');
    expect(xml).toContain(financialValues[0]);
  } finally {
    if (dirname(directory) !== parent || !basename(directory).startsWith('unode-docx-table-fit-')) throw new Error('Unexpected test fixture path');
    await rm(directory, { recursive: true, force: true });
  }
});

it('falls back when a verified font snapshot contains unusable metrics', async () => {
  const font = tableFitFont('bold');
  const bytes = Buffer.from(font.bytes);
  const directory = Array.from({ length: bytes.readUInt16BE(4) }, (_, i) => 12 + i * 16);
  const head = directory.find(at => bytes.toString('ascii', at, at + 4) === 'head');
  expect(head).toBeDefined();
  bytes.write('xxxx', head!, 'ascii');
  const source = { ...font, id: 'broken', sha256: createHash('sha256').update(bytes).digest('hex') };
  const reply = await invokeDocxJob({ language: 'zh-Hans', blocks: [financialTable] }, () => ({ sources: [source] }));
  expect(reply).toMatchObject({ ok: true });
  const zip = await JSZip.loadAsync(reply.bytes);
  expect(await zip.file('word/document.xml')!.async('string')).toContain('<w:gridCol w:w="1292"/>');
});
