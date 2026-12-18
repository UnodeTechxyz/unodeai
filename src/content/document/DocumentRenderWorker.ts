import { parentPort } from 'node:worker_threads';
import { DocumentFailure } from './DocumentContracts';
import { validateDocumentRequest } from './DocumentValidation';
import { renderDocx } from './DocxRenderer';
import { admitDocumentLayout, documentLayoutWarnings } from './DocumentLayoutAdmission';
import { renderPdf } from './PdfRenderer';
import { documentFontMetrics, DocumentFontProtocolFailure, type DocumentFontSource, type DocumentFontStyle } from './DocumentFontMetrics';
import { bindDocumentData } from './DocumentDataBinding';
import { checkDocumentData } from './DocumentDataCheck';
import { DocumentDataFailure } from './DocumentDataFailure';
import type { WorkbookBindingInput } from '../WorkbookBinding';

if (!parentPort) throw new Error('Document renderer requires a parent port.');
parentPort.once('message', async (job: { jobId: string; format: unknown; template: unknown; document: unknown; filename?: unknown; source_bindings?: unknown; bindings?: WorkbookBindingInput[] }) => {
  const jobId = typeof job?.jobId === 'string' && job.jobId.length <= 100 ? job.jobId : '';
  try {
    // Title normalization already happened exactly once in the host queue. Only a basename is supplied for untitled metadata.
    const canonical = validateDocumentRequest({ schema_version: 1, path: job.filename ?? `render.${job.format}`, format: job.format,
      template: job.template, document: job.document, ...(job.source_bindings === undefined ? {} : { source_bindings: job.source_bindings }) }, { canonical: true });
    if (!jobId) throw new DocumentFailure('invalid-input');
    if (job.bindings !== undefined && !Array.isArray(job.bindings)) throw new DocumentDataFailure('selection');
    const bound = bindDocumentData(canonical, job.bindings ?? []); const request = bound.request;
    const bindingLayoutWarnings = request.source_bindings?.length ? (request.format === 'docx' ? documentLayoutWarnings(request.document) : []) : undefined;
    // The host supplies job-bound font snapshots. The worker never opens a font path itself.
    const cache = new Map<string, DocumentFontSource>();
    let requestId = 0;
    async function* readFonts(language: string, style: DocumentFontStyle) {
      for (let index = 0; ; index++) {
        const response = await new Promise<{ sources: DocumentFontSource[]; done: boolean }>((resolve, reject) => {
          const id = ++requestId;
          const answer = (message: any) => {
            parentPort!.off('message', answer);
            if (message?.kind !== 'font-data' || message.jobId !== jobId || message.requestId !== id
              || !Array.isArray(message.sources) || message.sources.length > 1 || typeof message.done !== 'boolean') {
              reject(new DocumentFontProtocolFailure()); return;
            }
            const sources: DocumentFontSource[] = [];
            for (const value of message.sources) {
              if (!value || typeof value.id !== 'string' || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)
                || typeof value.family !== 'string' || (value.postscriptName !== undefined && typeof value.postscriptName !== 'string')
                || (value.bytes !== undefined && !(value.bytes instanceof ArrayBuffer))) {
                reject(new DocumentFontProtocolFailure()); return;
              }
              if (value.bytes instanceof ArrayBuffer && !cache.has(value.id)) {
                cache.set(value.id, { bytes: value.bytes, sha256: value.sha256, family: value.family });
              } else if (value.bytes !== undefined) { reject(new DocumentFontProtocolFailure()); return; }
              const source = cache.get(value.id);
              if (!source || source.sha256 !== value.sha256) { reject(new DocumentFontProtocolFailure()); return; }
              sources.push({ ...source, family: value.family, postscriptName: value.postscriptName });
            }
            resolve({ sources, done: message.done });
          };
          parentPort!.on('message', answer);
          parentPort!.postMessage({ kind: 'font-read', jobId, requestId: id, index, language, style });
        });
        yield* response.sources;
        if (response.done) return;
      }
    }
    if (request.format !== 'docx') {
      const admission = admitDocumentLayout(request.document);
      const issue = admission.fields.flatMap(field => field.issues)[0];
      if (issue) throw new DocumentFailure(issue.code);
      const rendered = await renderPdf(request, readFonts);
      const bytes = Uint8Array.from(rendered.bytes).buffer;
      const dataBindings = await checkDocumentData(rendered.bytes, bound.expectations, 'pdf', request);
      parentPort!.postMessage({ jobId, ok: true, bytes, stats: { ...rendered.stats, ...(dataBindings.length ? { dataBindings } : {}) }, fontPlan: rendered.fontPlan,
        ...(bindingLayoutWarnings ? { bindingLayoutWarnings } : {}) }, [bytes]);
      return;
    }
    const yazl = require('yazl') as { ZipFile: new () => import('./DocxRenderer').DocumentZip };
    const rendered = await renderDocx(request, () => new yazl.ZipFile(), documentFontMetrics(readFonts, 'docx'));
    const bytes = Uint8Array.from(rendered.bytes).buffer;
    const dataBindings = await checkDocumentData(rendered.bytes, bound.expectations, 'docx', request);
    parentPort!.postMessage({ jobId, ok: true, bytes, stats: { ...rendered.stats, ...(dataBindings.length ? { dataBindings } : {}) },
      ...(bindingLayoutWarnings ? { bindingLayoutWarnings } : {}) }, [bytes]);
  } catch (error) {
    parentPort!.postMessage({ jobId, ok: false, code: error instanceof DocumentFailure ? error.code : error instanceof RangeError ? 'out-of-memory' : 'worker-exit',
      ...(error instanceof DocumentDataFailure ? { bindingIssue: error.bindingIssue, bindingIndex: error.bindingIndex, bindingField: error.bindingField } : {}),
      ...(error instanceof DocumentFailure && error.code === 'layout-unrepresentable' && error.blockIndex !== undefined ? { blockIndex: error.blockIndex } : {}) });
  } finally {
    parentPort!.close();
  }
});
