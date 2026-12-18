import { resolve } from 'node:path';
import { DocumentFailure } from '../DocumentContracts';
import { FontResourceBroker } from '../FontResourceBroker';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import type { WorkbookBindingInput } from '../../WorkbookBinding';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DocumentRenderer, documentWorkerHeapMb } from '../DocumentRenderer';
import { validateDocumentRequest } from '../DocumentValidation';

const request = () => validateDocumentRequest({ schema_version: 1, path: 'proof.docx', format: 'docx', template: 'report-v1',
  document: { title: 'Proof', blocks: [{ type: 'paragraph', content: [{ text: 'body' }] }] } });
class FakeWorker extends EventEmitter {
  posted: any;
  autoExit = true;
  postMessage(value: unknown) { this.posted = value; }
  terminate = vi.fn(async () => { if (this.autoExit) this.emit('exit', 1); return 1; });
  reply(extra: Record<string, unknown> = {}) {
    this.emit('message', { jobId: this.posted.jobId, ok: true, bytes: Uint8Array.of(1, 2, 3).buffer,
      stats: { format: 'docx', template: 'report-v1', rendererRevision: 2, blocks: 1, headings: 0, clauses: 0, tables: 0,
        fontManifestDigest: 'a'.repeat(64) }, ...extra });
  }
}
const fixture = () => {
  const workers: FakeWorker[] = [];
  const renderer = new DocumentRenderer('/host/worker.cjs', () => { const worker = new FakeWorker(); workers.push(worker); return worker; });
  return { renderer, workers };
};
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('bounded document render queue and observed worker exit', () => {
  it.each([0, 2, -1])('rejects out-of-order first font request %s at the production host boundary', async requestId => {
    const workers: FakeWorker[] = [];
    const renderer = new DocumentRenderer('/host/worker.cjs', () => { const worker = new FakeWorker(); workers.push(worker); return worker; },
      { forbiddenRoots: () => [], candidates: () => [] });
    const pdf = validateDocumentRequest({ ...request(), format: 'pdf', path: 'proof.pdf', document: { ...request().document, language: 'en' } });
    const pending = renderer.render(pdf, new AbortController().signal, () => true);
    const checked = pending.then(() => ({ code: 'unexpected-success' }), error => error);
    workers[0].emit('message', { kind: 'font-read', jobId: workers[0].posted.jobId, requestId, index: 0, language: 'en', style: 'regular' });
    await vi.advanceTimersByTimeAsync(30_000); expect(await checked).toMatchObject({ code: 'font-resource-invalid' });
    expect(workers[0].terminate).toHaveBeenCalledOnce();
  });
  it('passes no target path to the worker and waits for real exit before releasing the next slot', async () => {
    const { renderer, workers } = fixture(); const signal = new AbortController().signal;
    const first = renderer.render(request(), signal, () => true);
    const secondRequest = request(); const second = renderer.render(secondRequest, signal, () => true);
    secondRequest.document.title![0].text = 'mutated';
    expect(workers).toHaveLength(1); expect(workers[0].posted).not.toHaveProperty('path');
    let delivered = false; void first.then(() => { delivered = true; });
    workers[0].reply(); await Promise.resolve();
    expect(delivered).toBe(false); expect(workers).toHaveLength(1);
    workers[0].emit('exit', 0); await first; await vi.advanceTimersByTimeAsync(0);
    expect(workers).toHaveLength(2); expect(workers[1].posted.document.title[0].text).toBe('Proof');
    workers[1].reply(); workers[1].emit('exit', 0); await second;
  });
  // v0.9.99: no render deadline. A slow render still finishes; Stop terminates it and waits for an observed exit.
  it('lets a slow render run past the former 30 s budget, and Stop still ends it after an observed exit', async () => {
    const { renderer, workers } = fixture();
    const slow = renderer.render(request(), new AbortController().signal, () => true);
    let settled = false; void slow.finally(() => { settled = true; }).catch(() => {});
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(settled).toBe(false); expect(workers[0].terminate).not.toHaveBeenCalled();
    workers[0].reply(); workers[0].emit('exit', 0); await expect(slow).resolves.toHaveProperty('bytes');
    const abort = new AbortController(); const stopped = renderer.render(request(), abort.signal, () => true);
    await vi.advanceTimersByTimeAsync(0); await vi.advanceTimersByTimeAsync(5 * 60_000);
    const checked = expect(stopped).rejects.toMatchObject({ code: 'cancelled' });
    abort.abort(); await vi.advanceTimersByTimeAsync(0); await checked;
    expect(workers[1].terminate).toHaveBeenCalledOnce();
  });
  it('reports an unconfirmed stop but starts a fresh worker for the next document without reloading', async () => {
    const { renderer, workers } = fixture(); const abort = new AbortController();
    const pending = renderer.render(request(), abort.signal, () => true); workers[0].autoExit = false;
    const checked = expect(pending).rejects.toMatchObject({ code: 'render-stop-unconfirmed' });
    abort.abort(); await vi.advanceTimersByTimeAsync(2000); await checked;
    await vi.advanceTimersByTimeAsync(0);
    const next = renderer.render(request(), new AbortController().signal, () => true);
    expect(workers).toHaveLength(2);
    workers[0].reply(); // A late reply belongs to the failed job, not the replacement.
    workers[1].reply(); workers[1].emit('exit', 0); await expect(next).resolves.toHaveProperty('bytes');
  });
  it('a valid message followed by a nonzero exit is not a successful render', async () => {
    const { renderer, workers } = fixture();
    const pending = renderer.render(request(), new AbortController().signal, () => true);
    workers[0].reply(); workers[0].emit('exit', 1);
    await expect(pending).rejects.toMatchObject({ code: 'worker-exit' });
  });
  it('removes queued cancellation immediately and refuses stale identities before spawning', async () => {
    const { renderer, workers } = fixture(); const signal = new AbortController().signal;
    const first = renderer.render(request(), signal, () => true);
    const abort = new AbortController(); const waiting = renderer.render(request(), abort.signal, () => true);
    abort.abort(); await expect(waiting).rejects.toMatchObject({ code: 'cancelled' });
    await expect(renderer.render(request(), signal, () => false)).rejects.toMatchObject({ code: 'cancelled' });
    workers[0].reply(); workers[0].emit('exit', 0); await first;
    expect(workers).toHaveLength(1);
  });
  it('cancellation after the reply but before exit discards bytes instead of allowing a commit', async () => {
    const { renderer, workers } = fixture(); const abort = new AbortController();
    const pending = renderer.render(request(), abort.signal, () => true);
    workers[0].reply(); abort.abort(); workers[0].emit('exit', 0);
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
  });
  it('rejects wrong job, forged stats, fabricated DOCX pages and duplicate replies', async () => {
    for (const extra of [{ jobId: 'other-job' }, { stats: { format: 'pdf' } },
      { stats: { format: 'docx', template: 'report-v1', blocks: 1, headings: 0, clauses: 0, tables: 0, rendererRevision: 2, fontManifestDigest: 'a'.repeat(64), pages: 99 } }]) {
      const { renderer, workers } = fixture();
      const pending = renderer.render(request(), new AbortController().signal, () => true);
      workers[0].reply(extra); workers[0].reply(); workers[0].emit('exit', 0);
      await expect(pending).rejects.toMatchObject({ code: 'worker-exit' });
    }
  });
  // v0.9.99: routine load queues cooperatively: no busy refusal at a fifth waiter and no queue deadline.
  it('queues six waiting jobs past the former limit of four and renders each in order, one worker at a time', async () => {
    const { renderer, workers } = fixture(); const signal = new AbortController().signal;
    const jobs = Array.from({ length: 7 }, () => renderer.render(request(), signal, () => true));
    await vi.advanceTimersByTimeAsync(60_000);
    for (let i = 0; i < jobs.length; i++) {
      await vi.waitFor(() => expect(workers).toHaveLength(i + 1));
      workers[i].reply(); workers[i].emit('exit', 0);
      await expect(jobs[i]).resolves.toHaveProperty('bytes');
    }
    expect(workers).toHaveLength(7);
  });
  it('sizes the worker heap from the input and reports a worker that runs out of memory as out-of-memory', async () => {
    const limits: number[] = []; const workers: FakeWorker[] = [];
    const renderer = new DocumentRenderer('/host/worker.cjs', (_path, given) => { limits.push(given.maxOldGenerationSizeMb);
      const worker = new FakeWorker(); workers.push(worker); return worker; });
    const large = validateDocumentRequest({ ...request(), document: { ...request().document,
      blocks: [{ type: 'paragraph', content: [{ text: 'x'.repeat(8 * 1_048_576) }] }] } });
    const pending = renderer.render(large, new AbortController().signal, () => true);
    const checked = expect(pending).rejects.toMatchObject({ code: 'out-of-memory' });
    await vi.waitFor(() => expect(workers).toHaveLength(1));
    expect(limits[0]).toBe(documentWorkerHeapMb(large)); expect(limits[0]).toBeGreaterThan(256);
    workers[0].emit('error', Object.assign(new Error('heap'), { code: 'ERR_WORKER_OUT_OF_MEMORY' })); workers[0].emit('exit', 1);
    await checked;
    expect(documentWorkerHeapMb(request())).toBe(256);
    const pdf = validateDocumentRequest({ ...large, format: 'pdf', path: 'proof.pdf' });
    expect(documentWorkerHeapMb(pdf, 64 * 1024 ** 3)).toBeGreaterThan(documentWorkerHeapMb(large, 64 * 1024 ** 3));
    // The heap never asks for more than half of the machine's memory; beyond that a real out-of-memory is reported.
    expect(documentWorkerHeapMb(pdf, 4 * 1024 ** 3)).toBe(2048);
  });
});

it('discards a chart reply when Stop arrives before the embedded-workbook worker exit', async () => {
  const { renderer, workers } = fixture(); const abort = new AbortController();
  const chart = validateDocumentRequest({ ...request(), document: { blocks: [
    { type: 'chart', kind: 'bar', title: 'Chart', categories: ['A'], series: [{ label: 'S', values: [1] }] },
  ] } });
  const pending = renderer.render(chart, abort.signal, () => true);
  workers[0].reply({ stats: { format: 'docx', template: 'report-v1', rendererRevision: 2, blocks: 1,
    headings: 0, clauses: 0, tables: 0, charts: 1, fontManifestDigest: 'a'.repeat(64) } });
  await Promise.resolve();
  abort.abort(); workers[0].emit('exit', 0);
  await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
});

it('brokers the effective Chinese font profile for generated chart characters in an ASCII-only zh document', async () => {
  const worker = new FakeWorker();
  const candidates = vi.fn(() => []);
  const renderer = new DocumentRenderer('/host/worker.cjs', () => worker, { forbiddenRoots: () => [], candidates });
  const chart = validateDocumentRequest({ ...request(), format: 'pdf', path: 'proof.pdf', document: { language: 'zh', blocks: [
    { type: 'chart', kind: 'bar', title: [{ text: 'Chart', language: 'en' }], categories: ['A'],
      series: [{ label: 'S', values: [5000] }], data_table: true },
  ] } });
  const pending = renderer.render(chart, new AbortController().signal, () => true);
  expect(candidates).toHaveBeenCalledWith('zh-Hans', 'regular');
  expect(candidates).toHaveBeenCalledWith('zh-Hans', 'bold');
  worker.emit('message', { kind: 'font-read', jobId: worker.posted.jobId, requestId: 1, index: 0, language: 'zh-Hans', style: 'regular' });
  expect(worker.posted).toMatchObject({ kind: 'font-data', requestId: 1, sources: [], done: true });
  const checked = expect(pending).rejects.toMatchObject({ code: 'font-unavailable' });
  worker.emit('message', { jobId: worker.posted.jobId, ok: false, code: 'font-unavailable' });
  await checked;
});

it('rejects missing forged or mis-scoped chart worker facts at the host boundary', async () => {
  const ref = 'transformation-12345678-1234-1234-1234-123456789abc';
  const snapshot = 'workbook-12345678-1234-1234-1234-123456789abc';
  const target = { kind: 'chart', series_index: 0, role: 'values' };
  const selection = { transformation_ref: ref, fields: ['value'] };
  const chart = validateDocumentRequest({ ...request(), document: { blocks: [
    { type: 'chart', kind: 'bar', title: 'Chart', categories: ['A'], series: [{ label: 'S', values: [1] }] },
  ] }, source_bindings: [{ block_index: 0, target, data_from: selection }] });
  const binding = { transformationRef: ref, bytes: 1, directory: '', dataRef: 'data-test',
    manifest: { table: { rows: 1, columns: ['value'] }, source_reads: [{ snapshot_ref: snapshot, source_sha256: 'a'.repeat(64) }] } } as WorkbookBindingInput;
  const digest = createHash('sha256').update(Buffer.from([1, 2, 3])).digest('hex');
  const good = { binding: 0, block_index: 0, chart: 1, target, transformation_ref: ref, selection,
    sources: [{ snapshot_ref: snapshot, sha256: 'a'.repeat(64) }], rows: 1, cells: 1, unresolved_cells: 0, structural_cells: 0,
    normalized_cells: 0, partial: false, supplied: { cells: 1, differences: 1 }, output: { status: 'passed', compared_cells: 1,
      differences: 0, package_sha256: digest, text_comparison: 'document-chart-cache-workbook' } };
  const altered = [
    [], [good, good], [{ ...good, chart: 2 }], [{ ...good, target: { ...target, role: 'categories' } }],
    [{ ...good, target: { ...target, series_index: 1 } }],
    [{ ...good, transformation_ref: 'transformation-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' }],
    [{ ...good, sources: [{ ...good.sources[0], sha256: 'b'.repeat(64) }] }],
    [{ ...good, output: { ...good.output, package_sha256: 'b'.repeat(64) } }],
    [{ ...good, output: { ...good.output, status: 'not-performed', compared_cells: 0 } }],
    [{ ...good, partial: true }], [{ ...good, supplied: { cells: 0, differences: 0 } }],
  ];
  for (const facts of [[good], ...altered]) {
    const { renderer, workers } = fixture();
    const pending = renderer.render(chart, new AbortController().signal, () => true, [binding]);
    workers[0].reply({ stats: { format: 'docx', template: 'report-v1', rendererRevision: 2, blocks: 1, headings: 0,
      clauses: 0, tables: 0, charts: 1, fontManifestDigest: 'a'.repeat(64), dataBindings: facts }, bindingLayoutWarnings: [] });
    workers[0].emit('exit', 0);
    if (facts.length === 1 && facts[0] === good) await expect(pending).resolves.toMatchObject({ stats: { dataBindings: [good] } });
    else await expect(pending).rejects.toMatchObject({ code: 'worker-exit' });
  }
});

const tableRequest = () => validateDocumentRequest({ ...request(), document: { language: 'en', blocks: [
  { type: 'paragraph', content: [{ text: 'Outside the table', language: 'fr' }] },
  { type: 'table', headers: ['Column'], rows: [['Value']] },
] } });

it('scopes DOCX font profiles to author tables and rejects a non-table font request', async () => {
  const worker = new FakeWorker();
  const candidates = vi.fn(() => []);
  const host = new DocumentRenderer('unused', () => worker, { candidates, forbiddenRoots: () => [] });
  const pending = host.render(tableRequest(), new AbortController().signal, () => true);
  expect(candidates.mock.calls).toEqual([['en', 'bold'], ['en', 'regular']]);
  worker.emit('message', { kind: 'font-read', jobId: worker.posted.jobId, requestId: 1, index: 0, language: 'fr', style: 'regular' });
  await expect(pending).rejects.toMatchObject({ code: 'font-resource-invalid' });
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it('reports a DOCX discovery limit as empty metrics without stopping the render', async () => {
  const worker = new FakeWorker();
  const host = new DocumentRenderer('unused', () => worker, { forbiddenRoots: () => [],
    candidates: () => { throw new DocumentFailure('font-discovery-limit'); } });
  const pending = host.render(tableRequest(), new AbortController().signal, () => true);
  worker.emit('message', { kind: 'font-read', jobId: worker.posted.jobId, requestId: 1, index: 0, language: 'en', style: 'bold' });
  expect(worker.posted).toMatchObject({ kind: 'font-data', requestId: 1, done: true, sources: [] });
  worker.reply({ stats: { format: 'docx', template: 'report-v1', rendererRevision: 2, blocks: 2, headings: 0, clauses: 0, tables: 1,
    fontManifestDigest: 'a'.repeat(64) } });
  worker.emit('exit', 0);
  await expect(pending).resolves.toHaveProperty('bytes');
});

it('handles a broker font budget as a DOCX metric miss while preserving the PDF failure', async () => {
  const read = vi.spyOn(FontResourceBroker.prototype, 'read').mockRejectedValue(new DocumentFailure('font-budget'));
  try {
    for (const format of ['pdf', 'docx'] as const) {
      const worker = new FakeWorker();
      const host = new DocumentRenderer('unused', () => worker, { forbiddenRoots: () => [],
        candidates: (_language, style) => [{ file: resolve('synthetic.ttf'), family: 'UnodeTest', style }] });
      const pending = host.render({ ...tableRequest(), format, path: 'proof.' + format }, new AbortController().signal, () => true);
      const result = pending.catch(error => error);
      worker.emit('message', { kind: 'font-read', jobId: worker.posted.jobId, requestId: 1, index: 0, language: 'en', style: 'bold' });
      if (format === 'pdf') expect(await result).toMatchObject({ code: 'font-budget' });
      else {
        await vi.waitFor(() => expect(worker.posted).toMatchObject({ kind: 'font-data', requestId: 1, done: true, sources: [] }));
        worker.reply({ stats: { format: 'docx', template: 'report-v1', rendererRevision: 2, blocks: 2, headings: 0, clauses: 0, tables: 1,
          fontManifestDigest: 'a'.repeat(64) } });
        worker.emit('exit', 0);
        expect(await result).toHaveProperty('bytes');
      }
    }
  } finally { read.mockRestore(); }
});

it('cancels a DOCX table during a font read and waits for the worker to exit', async () => {
  const worker = new FakeWorker();
  worker.autoExit = false;
  let completed!: (value: Awaited<ReturnType<FontResourceBroker['read']>>) => void;
  const read = vi.spyOn(FontResourceBroker.prototype, 'read').mockImplementation(() => new Promise(resolve => { completed = resolve; }));
  try {
    const host = new DocumentRenderer('unused', () => worker, { forbiddenRoots: () => [],
      candidates: (_language, style) => [{ file: resolve('synthetic.ttf'), family: 'UnodeTest', style }] });
    const abort = new AbortController();
    const pending = host.render(tableRequest(), abort.signal, () => true);
    const observed = vi.fn();
    void pending.catch(observed);
    const posted = worker.posted;
    worker.emit('message', { kind: 'font-read', jobId: posted.jobId, requestId: 1, index: 0, language: 'en', style: 'bold' });
    expect(read).toHaveBeenCalledOnce();
    abort.abort(); await vi.advanceTimersByTimeAsync(0);
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(observed).not.toHaveBeenCalled();
    completed({ bytes: new ArrayBuffer(12), sha256: 'a'.repeat(64) });
    worker.emit('exit', 1);
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
    expect(worker.posted).toBe(posted);
  } finally { read.mockRestore(); }
});
