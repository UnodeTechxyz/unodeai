/**
 * v0.9.111 (slice B1): result references through the real WorkspaceTools entry. fetch_url names the page's extracted
 * text with a result reference; write_file({path, content_ref}) writes those bytes exactly through the ordinary write
 * path. The web is a stubbed global fetch; files, the asset store and the write path are real.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceTools } from '../WorkspaceTools';
import { ContentAssetStore, type PdfExtractor } from '../../content/ContentAssetStore';

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture(allowed: string[] = ['read', 'write'], files: Record<string, Buffer | string> = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-result-ref-'));
  roots.push(root);
  for (const [name, bytes] of Object.entries(files)) await fs.writeFile(path.join(root, name), bytes);
  return { root, tools: new WorkspaceTools(root, new Set(allowed), 'dev') };
}
function web(body: string) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } })));
}
const refOf = (output: string) => /\b(result-\d+) names /.exec(output)?.[1];

describe('a fetched page is saved exactly by its result reference', () => {
  const PAGE = 'Résumé — 第一行\r\nline two\r\n';

  it('names the extracted text with a reference, and write_file writes it byte for byte with a receipt', async () => {
    const { root, tools } = await fixture();
    web(PAGE);
    const fetched = await tools.run('fetch_url', { url: 'https://93.184.216.34/page' });
    expect(fetched.status, fetched.output).toBe('success');
    const ref = refOf(fetched.output);
    expect(ref).toMatch(/^result-\d+$/);
    expect(fetched.output).toContain(`content_ref: "${ref}"`);
    const held = await (tools as unknown as { contentAssets: { resultRefBytes(ref: string): Promise<{ bytes: Buffer }> } }).contentAssets.resultRefBytes(ref!);
    expect(held.bytes.toString('utf8')).toContain('Résumé — 第一行');
    const written = await tools.run('write_file', { path: 'saved.txt', content_ref: ref });
    expect(written.status, written.output).toBe('success');
    const bytes = await fs.readFile(path.join(root, 'saved.txt'));
    expect(bytes.equals(held.bytes)).toBe(true);
    expect(written.output).toContain(`Saved from ${ref} (extracted-text from fetch_url: ${bytes.length} bytes, sha256 ${sha(held.bytes)})`);
    expect(written.output).toContain(`The file read back holds ${bytes.length} bytes, sha256 ${sha(bytes)}, the same bytes.`);
  });

  it('writes exactly even over a file with a byte-order mark: the mark is not added to a reference', async () => {
    const { root, tools } = await fixture(['read', 'write'], { 'target.txt': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('old')]) });
    web(PAGE);
    const ref = refOf((await tools.run('fetch_url', { url: 'https://93.184.216.34/page' })).output);
    await tools.run('read_file', { path: 'target.txt' });
    expect((await tools.run('write_file', { path: 'target.txt', content_ref: ref })).status).toBe('success');
    const held = await (tools as unknown as { contentAssets: { resultRefBytes(ref: string): Promise<{ bytes: Buffer }> } }).contentAssets.resultRefBytes(ref!);
    expect((await fs.readFile(path.join(root, 'target.txt'))).equals(held.bytes)).toBe(true);
  });

  it('refuses what it cannot write exactly, and writes nothing', async () => {
    const { root, tools } = await fixture();
    web(PAGE);
    const ref = refOf((await tools.run('fetch_url', { url: 'https://93.184.216.34/page' })).output)!;
    expect((await tools.run('write_file', { path: 'a.txt', content: 'x', content_ref: ref })).output).toMatch(/exactly one of content or content_ref/);
    expect((await tools.run('write_file', { path: 'a.txt' })).output).toMatch(/missing required parameter\(s\): content \(or content_ref/);
    expect((await tools.run('write_file', { path: 'a.txt', content_ref: 'content-1' })).output).toMatch(/must be a result reference/);
    expect((await tools.run('write_file', { path: 'a.txt', content_ref: 'result-999' })).status).toBe('refused');
    // A reference whose asset belongs to another agent is not this agent's to write.
    const store = (tools as unknown as { contentAssets: { storeText(text: string, kind: string, owner: string): Promise<{ assetId: string }>; mintTextResultRef(id: string, text: string, facts: object): { ref: string } } }).contentAssets;
    const other = await store.storeText('someone else', 'tool-result', 'other-agent');
    const foreign = store.mintTextResultRef(other.assetId, 'someone else', { producer: 'fetch_url', representation: 'extracted-text', complete: true });
    expect((await tools.run('write_file', { path: 'a.txt', content_ref: foreign.ref })).status).toBe('refused');
    await expect(fs.access(path.join(root, 'a.txt'))).rejects.toThrow();
    // A strict caller's null for the field it leaves out is that field left out, either way round.
    expect((await tools.run('write_file', { path: 'n1.txt', content: null, content_ref: ref })).status).toBe('success');
    expect((await tools.run('write_file', { path: 'n2.txt', content: 'typed', content_ref: null })).status).toBe('success');
    expect(await fs.readFile(path.join(root, 'n2.txt'), 'utf8')).toBe('typed');
  });

  it('needs Write, and an ended reference writes nothing', async () => {
    const readOnly = await fixture(['read']);
    web(PAGE);
    const ref = refOf((await readOnly.tools.run('fetch_url', { url: 'https://93.184.216.34/page' })).output)!;
    expect((await readOnly.tools.run('write_file', { path: 'a.txt', content_ref: ref })).status).toBe('refused');

    const { root, tools } = await fixture();
    const ref2 = refOf((await tools.run('fetch_url', { url: 'https://93.184.216.34/page' })).output)!;
    const store = (tools as unknown as { contentAssets: { resultRef(ref: string): { assetId: string }; assets: Map<string, unknown> } }).contentAssets;
    store.assets.delete(store.resultRef(ref2).assetId);
    const ended = await tools.run('write_file', { path: 'b.txt', content_ref: ref2 });
    expect(ended.status).not.toBe('success');
    expect(ended.output).toContain('If you need the result again, run that tool again (for a web page, fetch_url)');
    await expect(fs.access(path.join(root, 'b.txt'))).rejects.toThrow();
  });
});

describe('web search results are saved exactly as search-results-json-v1', () => {
  const SOURCES = [
    { title: 'Résumé guide', url: 'https://example.org/a', page_age: '2 days', cited_text: ['First line' + '\r\n' + 'second'], source_status: 'search-result' },
    { title: 'Second', url: 'https://example.org/b', cited_text: [], source_status: 'search-result' },
  ];
  function searchHost(state: string) {
    return {
      enabled: () => true,
      search: vi.fn(async () => state === 'service-failed'
        ? { state, operationId: 'search-op-1', may_have_cost: true, details: { answer: '', sources: [], usage: {}, total: { basis: 'unavailable' } } }
        : { state, operationId: 'search-op-1', may_have_cost: true,
          details: { answer: 'An answer' + '\r\n' + 'over two lines', sources: SOURCES.map((source) => ({ ...source, cited_text: [...source.cited_text] })),
            usage: { web_search_requests: 1 }, estimatedSearchFee: 'USD $0.01', total: { basis: 'estimated' } } }),
    };
  }
  async function searched(state: string) {
    const f = await fixture();
    f.tools.setWebSearch({ host: searchHost(state) as never, turnId: () => 'turn-1' });
    return { ...f, result: await f.tools.run('web_search', { query: 'secret query words' }) };
  }

  it('keeps the fixed form, field order and LF, and write_file saves it byte for byte', async () => {
    const { root, tools, result } = await searched('completed');
    expect(result.status, result.output).toBe('success');
    const ref = refOf(result.output)!;
    expect(result.output).toContain('these results as search-results-json-v1');
    const written = await tools.run('write_file', { path: 'results.json', content_ref: ref });
    expect(written.status, written.output).toBe('success');
    expect(written.output).toContain(`Saved from ${ref} (search-results-json-v1 from web_search:`);
    const text = await fs.readFile(path.join(root, 'results.json'), 'utf8');
    expect(text).toBe(JSON.stringify({
      format: 'search-results-json-v1', state: 'completed', complete: true,
      answer: 'An answer' + '\r\n' + 'over two lines',
      sources: [
        { title: 'Résumé guide', url: 'https://example.org/a', page_age: '2 days', cited_text: ['First line' + '\r\n' + 'second'], source_status: 'search-result' },
        { title: 'Second', url: 'https://example.org/b', cited_text: [], source_status: 'search-result' },
      ],
    }, null, 2) + '\n');
    expect(text.includes('\r')).toBe(false);
    for (const absent of ['secret query words', 'search-op-1', 'USD', 'web_search_requests']) expect(text).not.toContain(absent);
  });

  it('says a partial result is partial, in the reference and the receipt', async () => {
    const { root, tools, result } = await searched('partial');
    const ref = refOf(result.output)!;
    expect(result.output).toContain('partial: the search stopped before it finished');
    const written = await tools.run('write_file', { path: 'partial.json', content_ref: ref });
    expect(written.output).toContain(', partial: the search stopped before it finished; these are the results it returned)');
    expect(JSON.parse(await fs.readFile(path.join(root, 'partial.json'), 'utf8'))).toMatchObject({ state: 'partial', complete: false,
      coverage: 'the search stopped before it finished; these are the results it returned' });
  });

  it('names no reference for a failed search', async () => {
    const { result } = await searched('service-failed');
    expect(result.status).toBe('failed');
    expect(refOf(result.output)).toBeUndefined();
  });
});

describe('a PDF page range is saved exactly as its extracted text, with its coverage', () => {
  const PDF = new TextEncoder().encode('%PDF-1.7' + '\n' + 'synthetic fixture');
  function extractor(pageText: (page: number) => string | undefined, totalPages: number, calls: Array<{ start: number; end: number }>): PdfExtractor {
    return {
      async extract(_path, range) {
        calls.push({ ...range });
        const last = Math.min(totalPages, range.end);
        return { totalPages, pages: Array.from({ length: Math.max(0, last - range.start + 1) }, (_, index) => {
          const page = range.start + index;
          const text = pageText(page);
          return { page, text, truncated: false, ocrRequired: !text };
        }) };
      },
    };
  }
  async function pdfTools(pageText: (page: number) => string | undefined, totalPages: number) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'unode-result-ref-pdf-'));
    roots.push(root);
    const calls: Array<{ start: number; end: number }> = [];
    const store = new ContentAssetStore({ extractor: extractor(pageText, totalPages, calls) });
    const tools = new WorkspaceTools(root, new Set(['read', 'write']), 'dev', undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, 'apply-edit', store);
    const stored = await store.storePdf(PDF, 'user-attachment', 'application/pdf', 'dev');
    if ('error' in stored) throw new Error(stored.error);
    return { root, tools, store, calls, assetId: stored.assetId };
  }

  it('names a named range, marks the page with no text layer, and write_file saves that text byte for byte', async () => {
    const { root, tools, store, assetId } = await pdfTools((page) => (page === 2 ? undefined : `text of page ${page}` + '\n' + 'second line'), 3);
    try {
      const read = await tools.run('read_extracted_content', { assetId, pages: { start: 1, end: 3 } });
      expect(read.status, read.output).toBe('success');
      expect(read.output).toContain('names the extracted text of pages 1-3 (of 3) of this PDF, not the PDF itself');
      expect(read.output).toContain('partial: pages 1-3 of 3; no text layer on page 2 (OCR required, not extracted)');
      const ref = refOf(read.output)!;
      const written = await tools.run('write_file', { path: 'pages.txt', content_ref: ref });
      expect(written.status, written.output).toBe('success');
      expect(written.output).toContain(`Saved from ${ref} (pdf-extracted-text from read_extracted_content:`);
      expect(await fs.readFile(path.join(root, 'pages.txt'), 'utf8')).toBe(
        '[Page 1]' + '\n' + 'text of page 1' + '\n' + 'second line' + '\n' + '\n'
        + '[Page 2: no text layer; OCR required, not extracted]' + '\n' + '\n'
        + '[Page 3]' + '\n' + 'text of page 3' + '\n' + 'second line' + '\n');
    } finally { await store.dispose(); }
  });

  it('a whole-text range is complete; a read with no range and a continued read name nothing new', async () => {
    const { tools, store, calls, assetId } = await pdfTools((page) => `page ${page}`, 70);
    try {
      const one = await tools.run('read_extracted_content', { assetId, pages: { start: 5, end: 5 } });
      expect(one.output).toContain('names the extracted text of page 5 (of 70) of this PDF');
      expect(one.output).not.toContain('partial:');

      const unnamed = await tools.run('read_extracted_content', { assetId });
      expect(refOf(unnamed.output)).toBeUndefined();

      calls.length = 0;
      const first = await tools.run('read_extracted_content', { assetId, pages: { start: 1, end: 70 } });
      expect(first.output).toContain('names the extracted text of pages 1-70 (of 70)');
      expect(first.output).toMatch(/More follows from page 61/);
      const next = await tools.run('read_extracted_content', { assetId, pages: { start: 61, end: 70 } });
      expect(next.output).toContain('Page 70: page 70');
      expect(refOf(next.output)).toBeUndefined();
      // The same range asked again after it was read to its end is a new read, and is named again.
      const again = await tools.run('read_extracted_content', { assetId, pages: { start: 61, end: 70 } });
      expect(refOf(again.output)).toMatch(/^result-\d+$/);
    } finally { await store.dispose(); }
  });
});
