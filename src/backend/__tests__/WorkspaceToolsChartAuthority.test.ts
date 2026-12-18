import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { saveHost } from './attachmentSaveFixtures';
import { removeTemporaryFolders, temporaryFolder } from './pathSafetyFixtures';
import type { WorkbookReader } from '../../content/WorkbookReader';
import type { WorkbookBindingInput } from '../../content/WorkbookBinding';
import { WorkbookTableWriter } from '../../content/WorkbookTable';
import { bindDocumentData } from '../../content/document/DocumentDataBinding';
import { checkDocumentData } from '../../content/document/DocumentDataCheck';
import { renderDocx } from '../../content/document/DocxRenderer';
import { DocumentRenderer } from '../../content/document/DocumentRenderer';

afterEach(removeTemporaryFolders);
const ref = 'transformation-' + randomUUID();
function args(format: 'docx' | 'pdf' = 'docx', bound = true) {
  return { schema_version: 1, path: 'chart.' + format, format, template: 'report-v1', document: { language: 'en', blocks: [
    { type: 'chart', kind: 'bar', title: 'Chart', categories: ['A'], series: [{ label: 'S', values: [1] }] },
  ] }, ...(bound ? { source_bindings: [{ block_index: 0, target: { kind: 'chart', series_index: 0, role: 'values' },
    data_from: { transformation_ref: ref, fields: ['value'] } }] } : {}) };
}
it('refuses to commit a bound chart after its retained source lease expires during approval', async () => {
  let live = true;
  const h = await saveHost({ ask: true, approve: async () => { live = false; return 'once'; } });
  const tools = h.tools(); const directory = await temporaryFolder('unode-chart-lease-'); await mkdir(join(directory, 'table'));
  const writer = new WorkbookTableWriter(join(directory, 'table'), ['value']);
  writer.append({ repeat: 1, cells: { value: { kind: 'number', exact: { numerator: '2', denominator: '1' } } } });
  const table = writer.info('table'); writer.close();
  const binding = { transformationRef: ref, directory, dataRef: 'data-test', bytes: 1, manifest: { table,
    source_reads: [{ snapshot_ref: 'workbook-' + randomUUID(), source_sha256: 'a'.repeat(64) }] } } as WorkbookBindingInput;
  // The real workbook-source permission path is covered in WorkbookDocumentBinding.test.ts.
  // This controlled lease isolates the exact approval-to-commit boundary from the worker build.
  tools.setWorkbookReader({ releaseSnapshots: vi.fn(), withTransformations: async (_refs, _authorize, work) =>
    work([binding], () => live) } as unknown as WorkbookReader);
  tools.setDocumentRenderer({ render: async request => {
    const filled = bindDocumentData(request, [binding]);
    const rendered = await renderDocx(filled.request, () => new (require('yazl').ZipFile)());
    const dataBindings = await checkDocumentData(rendered.bytes, filled.expectations, 'docx', filled.request);
    return { ...rendered, stats: { ...rendered.stats, dataBindings }, bindingLayoutWarnings: [] };
  } });
  tools.beginTurn();
  const file = join(h.root, args().path); await writeFile(file, 'PRIOR');
  try {
    const saved = await tools.run('write_document', args());
    expect(h.state.approvals).toHaveLength(1); expect(saved.documentWrite?.code).not.toBe('written');
    expect(await readFile(file, 'utf8')).toBe('PRIOR');
  } finally { tools.retire(); }
});
it.each(['docx', 'pdf'] as const)('Stop during the chart %s worker leaves prior bytes without a receipt', async format => {
  const h = await saveHost({ ask: true }); const tools = h.tools(); const abort = new AbortController();
  class PendingWorker extends EventEmitter {
    posted: unknown;
    postMessage(message: unknown) { this.posted = message; }
    terminate = vi.fn(async () => { this.emit('exit', 1); return 1; });
  }
  const worker = new PendingWorker();
  tools.setDocumentRenderer(new DocumentRenderer('/host/chart-worker.cjs', () => worker, { forbiddenRoots: () => [], candidates: () => [] }));
  tools.beginTurn(); const file = join(h.root, args(format, false).path); await writeFile(file, 'PRIOR');
  try {
    const pending = tools.run('write_document', args(format, false), { signal: abort.signal });
    await vi.waitFor(() => expect(worker.posted).toBeDefined());
    abort.abort();
    const saved = await pending; expect(saved.documentWrite).toMatchObject({ code: 'cancelled', targetEffect: 'none' });
    expect(worker.terminate).toHaveBeenCalledOnce(); expect(await readFile(file, 'utf8')).toBe('PRIOR');
    expect(h.state.approvals).toEqual([]);
  } finally { tools.retire(); }
});
it('keeps the existing Read Off refusal for chart bindings', async () => {
  const h = await saveHost({ capabilities: ['write'] }); const tools = h.tools();
  const render = vi.fn(); tools.setDocumentRenderer({ render }); tools.beginTurn();
  try {
    const result = await tools.run('write_document', args());
    expect(result.status).toBe('refused'); expect(result.output).toContain('Read is Off for this agent. Source-bound document cells need Read. No document was written.');
    expect(render).not.toHaveBeenCalled();
  } finally { tools.retire(); }
});
