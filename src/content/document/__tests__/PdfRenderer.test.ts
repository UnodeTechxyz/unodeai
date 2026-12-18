import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { build } from 'esbuild';
import { PDFDocument, PDFRawStream, PDFName, PDFDict, decodePDFRawStream } from 'pdf-lib';
import { selectDocumentFontFace } from '../FontFaceSelection';
import { bindSubsetPdfFontAdapter } from '../PdfFontAdapter';
import { renderPdf } from '../PdfRenderer';
import { validateDocumentRequest } from '../DocumentValidation';
import { pdfTestCollection, pdfTestFont } from './pdfTestFont';
import { platformSystemFontCandidates, type SystemFontDiscovery } from '../../../office/platform/SystemFontPlatform';
import { PdfEditor, type PdfEditJob } from '../../../office/pdf/PdfEditor';
import { makePdf, source, textPort } from '../../../office/pdf/__tests__/pdfFixtures';
import { DocumentRenderer } from '../DocumentRenderer';
import { englishGrid, englishProse, englishTable, englishToken, financialGrid, financialLabel, financialValues,
  fittedRequest, tableFitFonts, financialTable, quantityFitFonts, quantityTable, quantityValues,
  currencyFitFonts, currencyTable, currencyValues } from './tableFitFixture';

const request = (blocks: unknown[], extra: object = {}) => validateDocumentRequest({ schema_version: 1, path: 'proof.pdf', format: 'pdf',
  template: 'report-v1', document: { title: 'PROOF', language: 'en', blocks, ...extra } });
const fonts = async (_language: string, style: 'regular' | 'bold') => {
  const bytes = Uint8Array.from(pdfTestFont(style === 'bold')).buffer;
  return [{ bytes, sha256: createHash('sha256').update(new Uint8Array(bytes)).digest('hex'), family: 'UnodeTest' }];
};
const base = path.join(process.cwd(), '.audit-repro', 'pdf-consumer-tests'); const directories: string[] = [];
afterEach(async () => { for (const dir of directories.splice(0)) {
  if (path.dirname(dir) !== base || !path.basename(dir).startsWith('job-')) throw new Error('Bad cleanup path');
  await rm(dir, { recursive: true, force: true });
} });

describe('actual PDF renderer, font subset and document worker', () => {
  it('renders decomposed modern Hangul through canonical syllables and copyable PDF text', async () => {
    const rendered = await renderPdf(request([{ type: 'paragraph', content: [{ text: '\u1112\u1161\u11ab\u1100\u1173\u11af', language: 'ko' }] }]),
      async (_language, style) => {
        const bytes = Uint8Array.from(pdfTestFont(style === 'bold', '한글')).buffer;
        return [{ bytes, sha256: createHash('sha256').update(new Uint8Array(bytes)).digest('hex'), family: 'UnodeTest' }];
      });
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const document = await getDocument({ data: Uint8Array.from(rendered.bytes), useSystemFonts: false }).promise;
    try {
      const content = await (await document.getPage(1)).getTextContent();
      expect(content.items.map(item => 'str' in item ? item.str : '').join('')).toContain('한글');
    } finally { await document.destroy(); }
  });
  it('renders contract symbols and simple Greek/Cyrillic with copyable Unicode text', async () => {
    const value = '\u00a7 3.2 \u00a9 2026 \u2122 \u2192 \u00bd \u03bc \u03a9 \u0414';
    const rendered = await renderPdf(request([{ type: 'paragraph', content: [{ text: value }] }]), async (_language, style) => {
      const bytes = Uint8Array.from(pdfTestFont(style === 'bold', value)).buffer;
      return [{ bytes, sha256: createHash('sha256').update(new Uint8Array(bytes)).digest('hex'), family: 'UnodeTest' }];
    });
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const loading = getDocument({ data: Uint8Array.from(rendered.bytes), useSystemFonts: false });
    const document = await loading.promise;
    try {
      const content = await (await document.getPage(1)).getTextContent();
      expect(content.items.map(item => 'str' in item ? item.str : '').join('')).toContain(value);
    } finally { await document.destroy(); }
  });
  it('keeps a heading with the following table header and first row, not alone on the previous page', async () => {
    const input = request([...Array.from({ length: 29 }, () => ({ type: 'paragraph', content: [{ text: 'A' }] })),
      { type: 'heading', level: 1, content: [{ text: 'FINAL' }] }, { type: 'table', headers: ['LEFT', 'RIGHT'], rows: [['A', 'B']] }]);
    const rendered = await renderPdf(input, fonts); const document = await PDFDocument.load(rendered.bytes);
    expect(document.getPageCount()).toBe(2);
    const firstFonts = document.getPage(0).node.Resources()!.lookup(PDFName.of('Font'), PDFDict).keys();
    expect(firstFonts).toHaveLength(1); // Only regular text: the heading's bold subset belongs to page 2.
  });
  it('uses the public subsetter actual CID for sparse and repeated source glyph ids', () => {
    const source = pdfTestFont(); const kit = require('fontkit');
    const { face, metadata } = selectDocumentFontFace(kit, source, { family: 'UnodeTest', style: 'regular' });
    const adapter = bindSubsetPdfFontAdapter(face, source, metadata, 'latn', 'ENG');
    const subset = adapter.fontkit.create().createSubset();
    expect(subset.includeGlyph(50)).toBe(1); expect(subset.includeGlyph(50)).toBe(1);
    expect(subset.includeGlyph(2)).toBe(2); expect(subset.includeGlyph(0)).toBe(0);
  });
  it('embeds real subsets, supports both weights and deterministic multi-page table layout', async () => {
    const input = request([{ type: 'heading', level: 1, content: [{ text: 'TERMS' }] },
      { type: 'clause', label: '1.', content: [{ text: 'CONTRACT '.repeat(600) }] },
      { type: 'table', headers: ['A', 'B'], rows: [["TEXT ".repeat(600), 'SECOND CELL']] },
      { type: 'signature', parties: [{ label: 'PROVIDER' }, { label: 'CUSTOMER' }] }]);
    const first = await renderPdf(input, fonts); const second = await renderPdf(input, fonts);
    expect(first.bytes).toEqual(second.bytes); expect(first.stats.pages).toBeGreaterThan(2);
    const saved = await PDFDocument.load(first.bytes, { updateMetadata: false }); expect(saved.getPageCount()).toBe(first.stats.pages);
    const embeddedGlyphCounts: number[] = [];
    for (const [, object] of saved.context.enumerateIndirectObjects()) if (object instanceof PDFRawStream) {
      const bytes = Buffer.from(decodePDFRawStream(object).decode());
      if (bytes.length < 12 || ![0x10000, 0x74727565].includes(bytes.readUInt32BE(0))) continue;
      for (let i = 0; i < bytes.readUInt16BE(4); i++) {
        const at = 12 + i * 16;
        if (bytes.toString('ascii', at, at + 4) === 'maxp') embeddedGlyphCounts.push(bytes.readUInt16BE(bytes.readUInt32BE(at + 8) + 4));
      }
    }
    expect(embeddedGlyphCounts.length).toBeGreaterThan(0); expect(embeddedGlyphCounts.every(count => count < 96)).toBe(true);
    const text = first.bytes.toString('latin1'); expect(text).toContain('/FontFile2'); expect(text).toContain('/ToUnicode');
    expect(text).not.toContain('/JavaScript'); expect(text).not.toContain('/URI');
  });
  it('does layout admission before reading fonts and refuses an invalid source digest', async () => {
    let reads = 0; const never = async () => { reads++; return []; };
    await expect(renderPdf(request([{ type: 'paragraph', content: [{ text: 'abc\u202e' }] }]), never)).rejects.toMatchObject({ code: 'unsupported-text-layout' });
    expect(reads).toBe(0);
    await expect(renderPdf(request([{ type: 'paragraph', content: [{ text: 'ABC' }] }]),
      async (language, style) => (await fonts(language, style)).map(source => ({ ...source, sha256: '0'.repeat(64) })))).rejects.toMatchObject({ code: 'font-resource-changed' });
  });
  it('paginates past the former 120 pages and wraps long headers and footers without clipping', async () => {
    const blocks = Array.from({ length: 121 }, (_, i) => i % 2 ? { type: 'page-break' } : { type: 'paragraph', content: [{ text: 'A' }] });
    // A 61-page explicit-break request is valid; long headers/footers wrap without being clipped away.
    const valid = await renderPdf(request(blocks), fonts); expect(valid.stats.pages).toBe(61);
    const wrapped = await renderPdf(request([{ type: 'paragraph', content: [{ text: 'BODY' }] }],
      { header: 'HEADER '.repeat(30), footer: 'FOOTER '.repeat(30) }), fonts);
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const reader = await getDocument({ data: Uint8Array.from(wrapped.bytes), useSystemFonts: false }).promise;
    try {
      const items = (await (await reader.getPage(1)).getTextContent()).items.filter(item => 'str' in item);
      const all = items.map(item => item.str).join(' ');
      expect(all.match(/HEADER/g)).toHaveLength(30); expect(all.match(/FOOTER/g)).toHaveLength(30);
      const body = items.find(item => item.str.includes('BODY'))!;
      const headerLines = items.filter(item => item.str.includes('HEADER'));
      const footerLines = items.filter(item => item.str.includes('FOOTER'));
      expect(headerLines.length).toBeGreaterThan(1); expect(footerLines.length).toBeGreaterThan(1);
      expect(headerLines.every(item => item.transform[5] > body.transform[5])).toBe(true);
      expect(footerLines.every(item => item.transform[5] < body.transform[5])).toBe(true);
    } finally { await reader.destroy(); }
    const over = Array.from({ length: 241 }, (_, i) => i % 2 ? { type: 'page-break' } : { type: 'paragraph', content: [{ text: 'A' }] });
    // v0.9.99: page 121 is a page, not a refusal.
    const long = await renderPdf(request(over), fonts); expect(long.stats.pages).toBe(121);
    expect((await PDFDocument.load(long.bytes)).getPageCount()).toBe(121);
  });
  it('runs the real bundled PDF worker and host FontResourceBroker, not a fake success reply', async () => {
    await mkdir(base, { recursive: true }); const dir = await mkdtemp(path.join(base, 'job-')); directories.push(dir);
    const regular = path.join(dir, 'regular.ttf'); const bold = path.join(dir, 'bold.ttf'); const unused = path.join(dir, 'unused.ttf');
    await writeFile(regular, pdfTestFont()); await writeFile(bold, pdfTestFont(true));
    const han = '\u5408\u540c';
    await writeFile(path.join(dir, 'Songti.ttc'), pdfTestCollection(['SC', 'TC'].flatMap(region => [false, true].map(isBold =>
      pdfTestFont(isBold, han, { family: 'Songti ' + region, postscriptName: 'STSongti-' + region + '-' + (isBold ? 'Bold' : 'Regular'), fsType: 8 })))));
    await writeFile(unused, Buffer.alloc(12)); await (await import('node:fs/promises')).truncate(unused, 64 * 1024 * 1024 + 1);
    const bundle = await build({ entryPoints: ['src/content/document/DocumentRenderWorker.ts'], bundle: true,
      platform: 'node', format: 'cjs', target: 'node18', write: false, metafile: true });
    expect(Object.keys(bundle.metafile.inputs)).toContain('node_modules/fontkit/dist/main.cjs');
    expect(Object.keys(bundle.metafile.inputs).some(file => /@napi-rs|\.node$/.test(file))).toBe(false);
    const renderer = new DocumentRenderer('unused.cjs', () => new Worker(bundle.outputFiles[0].text, { eval: true,
      execArgv: ['--require', path.resolve('scripts/document-worker-no-native.cjs')] }), {
      forbiddenRoots: () => [], candidates: (language, style) => language.startsWith('zh-') ? platformSystemFontCandidates(language, style, 'darwin', {}, [dir]) : [{ family: 'Missing', style, file: path.join(dir, 'missing.ttf') }, { family: 'UnodeTest', style, file: style === 'bold' ? bold : regular, postscriptName: style === 'bold' ? 'UnodeTest-Bold' : 'UnodeTest-Regular' },
        { family: 'Unused', style, file: unused }],
    });
    const rendered = await renderer.render(request([
      { type: 'table', headers: [[{ text: 'LEFT', language: 'es' }], [{ text: 'RIGHT', language: 'fr' }]], rows: [['ONE', 'TWO']] },
      { type: 'heading', level: 1, content: [{ text: 'TERMS' }] },
      { type: 'paragraph', content: [{ text: 'ABC 123' }, { text: han, language: 'zh-Hans' }, { text: han, language: 'zh-Hant', bold: true }] }]), new AbortController().signal, () => true);
    expect(rendered.stats).toMatchObject({ format: 'pdf', pages: 1, headings: 1, tables: 1 });
    expect((await PDFDocument.load(rendered.bytes)).getPageCount()).toBe(1);
  });
  it('keeps early fonts through the real generator and editor, but reports their existing errors if the limit precedes the fonts', async () => {
    await mkdir(base, { recursive: true }); const dir = await mkdtemp(path.join(base, 'job-')); directories.push(dir);
    const root = await realpath(dir); const first = path.join(root, 'first'); const large = path.join(root, 'large');
    await mkdir(first); await mkdir(large);
    for (const [bold, filename, postscriptName] of [[false, 'Arial.ttf', 'ArialMT'], [true, 'Arial Bold.ttf', 'Arial-BoldMT']] as const)
      await writeFile(path.join(first, filename), pdfTestFont(bold, '', { family: 'Arial', postscriptName, fsType: 8 }));
    for (let i = 0; i < 4097; i++) writeFileSync(path.join(large, `entry-${i}`), 'fixture');
    const bundle = await build({ entryPoints: ['src/content/document/DocumentRenderWorker.ts'], bundle: true,
      platform: 'node', format: 'cjs', target: 'node18', write: false });
    const editorWorker = path.join(root, 'PdfEditWorker.cjs');
    await build({ entryPoints: ['src/office/pdf/PdfEditWorker.ts'], outfile: editorWorker, bundle: true,
      platform: 'node', format: 'cjs', target: 'node18' });
    const generator = (roots: string[]) => {
      const discovery: SystemFontDiscovery = {};
      return new DocumentRenderer('unused.cjs', () => new Worker(bundle.outputFiles[0].text, { eval: true,
        execArgv: ['--require', path.resolve('scripts/document-worker-no-native.cjs')] }), {
        forbiddenRoots: () => [], candidates: (language, style) => platformSystemFontCandidates(language, style, 'darwin', {}, roots, discovery),
      });
    };
    const editor = (roots: string[]) => new PdfEditor(editorWorker,
      (language, discovery) => platformSystemFontCandidates(language, 'regular', 'darwin', {}, roots, discovery));
    const input = request([{ type: 'paragraph', content: [{ text: 'EARLY FONT' }] }]);
    const job: PdfEditJob = { input: { sources: [source(await makePdf([{ text: 'Page' }]))], inputCount: 1,
      operations: [{ op: 'add_text', page: 1, x: 20, y: 40, text: 'EARLY FONT', size: 12, color: '000000' }], flattenFormsBeforeMerge: false },
      languages: ['en'], forbiddenRoots: [] };
    const signal = new AbortController().signal; const current = () => true;
    const rendered = await generator([first, large]).render(input, signal, current);
    expect((await pageText(rendered.bytes, [1])).result[0].map(item => item.str).join(' ')).toContain('EARLY FONT');
    const edited = await editor([first, large]).edit(job, signal, current);
    expect((await textPort.pages(edited.bytes))[0].map(item => item.str).join(' ')).toContain('EARLY FONT');
    await expect(generator([large, first]).render(input, signal, current)).rejects.toMatchObject({ code: 'font-discovery-limit' });
    await expect(editor([large, first]).edit(job, signal, current)).rejects.toMatchObject({ message: 'font-unavailable',
      inputIssue: { location: 'fonts', issue: 'system font discovery limit' } });
  });
});

// v0.9.99: the 120-page and 12,000-line ceilings are gone; a long document paginates, and only content that no
// page can hold is unrepresentable. All of these use the real renderer and subsetter with the synthetic test font.
const pageText = async (bytes: Buffer, pages: number[]) => {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const reader = await getDocument({ data: Uint8Array.from(bytes), useSystemFonts: false }).promise;
  try {
    const result: Array<Array<{ str: string; x: number; y: number }>> = [];
    for (const page of pages) result.push((await (await reader.getPage(page)).getTextContent()).items
      .flatMap(item => 'str' in item ? [{ str: item.str, x: item.transform[4] as number, y: item.transform[5] as number }] : []));
    return { count: reader.numPages, result };
  } finally { await reader.destroy(); }
};
describe('PDF pagination past the former page and line ceilings', () => {
  it('renders more than 12,000 lines on more than 120 pages, every line present and every footer numbered from the real count', async () => {
    const text = Array.from({ length: 12_001 }, (_, i) => `LINE ${i + 1}`).join('\n');
    const rendered = await renderPdf(request([{ type: 'paragraph', content: [{ text }] }], { footer: 'PAGE' }), fonts);
    expect(rendered.stats.pages).toBeGreaterThan(120);
    const total = rendered.stats.pages!;
    const { count, result: [first, last] } = await pageText(rendered.bytes, [1, total]);
    expect(count).toBe(total);
    expect(first.map(item => item.str).join(' ')).toContain('LINE 1 ');
    const lastText = last.map(item => item.str).join(' ');
    expect(lastText).toContain('LINE 12001'); expect(lastText).toContain(`PAGE ${total} / ${total}`);
  }, 120_000);
  it('reserves footer space from the actual page count when two-digit page numbers wrap the footer', async () => {
    // Two footer lines with " 1 / 1" (the first-pass guess); with two-digit page numbers the second line wraps onto a third.
    const footer = `${'F'.repeat(95)} ${'G'.repeat(93)}`;
    // One-line paragraphs fill each page to its last line, so a reservation one footer line short shows.
    const blocks = Array.from({ length: 600 }, (_, i) => ({ type: 'paragraph', content: [{ text: `BODY ${i + 1}` }] }));
    const rendered = await renderPdf(request(blocks, { footer }), fonts);
    const total = rendered.stats.pages!; expect(total).toBeGreaterThanOrEqual(10);
    const { result: [full] } = await pageText(rendered.bytes, [total - 1]);
    const body = full.filter(item => item.str.includes('BODY')); const foot = full.filter(item => item.str.includes('FFF') || /\d+ \/ \d+/.test(item.str));
    expect(foot.length).toBeGreaterThan(0);
    // The body stops 12 pt above the footer's first line: lowest body baseline >= footer baseline + 12 + one footer line.
    expect(Math.min(...body.map(item => item.y)) - Math.max(...foot.map(item => item.y))).toBeGreaterThanOrEqual(25);
  });
  it('reflows content the old field limits kept small instead of failing: long labels, tall table headers, long signatures and punctuation runs', async () => {
    const long = 'LABEL '.repeat(400);
    const rendered = await renderPdf(request([
      { type: 'clause', label: long, content: [{ text: 'CLAUSE BODY' }] },
      { type: 'heading', level: 1, content: [{ text: 'TABLE' }] },
      { type: 'table', headers: ['HEADER '.repeat(700), 'B'], rows: [['ROW CELL', 'TWO'], ['LAST CELL', 'END']] },
      { type: 'signature', parties: [{ label: 'SIGNER '.repeat(900), name: 'NAME' }, { label: 'OTHER' }] },
      { type: 'paragraph', content: [{ text: '。'.repeat(300), language: 'ja' }] },
    ]), async (_language, style) => {
      const bytes = Uint8Array.from(pdfTestFont(style === 'bold', '。')).buffer;
      return [{ bytes, sha256: createHash('sha256').update(new Uint8Array(bytes)).digest('hex'), family: 'UnodeTest' }];
    });
    const { count, result } = await pageText(rendered.bytes, Array.from({ length: rendered.stats.pages! }, (_, i) => i + 1));
    const all = result.flat().map(item => item.str).join(' ');
    expect(count).toBeGreaterThan(2);
    for (const token of ['CLAUSE BODY', 'ROW CELL', 'LAST CELL', 'END', 'NAME', 'OTHER']) expect(all).toContain(token);
    expect(all.match(/LABEL/g)).toHaveLength(400); expect(all.match(/HEADER/g)).toHaveLength(700);
    expect(all.match(/SIGNER/g)).toHaveLength(900); expect(all.match(/。/g)).toHaveLength(300);
  });
  it('still reports a glyph no page cell can hold as unrepresentable layout, never as a capacity limit', async () => {
    const columns = 63;
    await expect(renderPdf(request([{ type: 'table', headers: Array(columns).fill('W'), rows: [Array(columns).fill('W')] }]), fonts))
      .rejects.toMatchObject({ code: 'layout-unrepresentable' });
  });
});

// v0.9.99: the former 4,096 distinct-character and 8 MiB font-subset budgets refused long CJK documents. With the real
// bundled worker, host font broker and the Windows system font, every distinct Han character of the basic block renders.
const yaHei = process.platform === 'win32' ? platformSystemFontCandidates('zh-Hans', 'regular')[0]?.file : undefined;
describe.runIf(process.platform === 'win32' && !!yaHei && existsSync(yaHei))('PDF with a Windows system font past the former glyph budgets', () => {
  it('renders 20,902 distinct Han characters into one PDF with a Microsoft YaHei subset', async () => {
    const bundle = await build({ entryPoints: ['src/content/document/DocumentRenderWorker.ts'], bundle: true,
      platform: 'node', format: 'cjs', target: 'node18', write: false });
    const renderer = new DocumentRenderer('unused.cjs', (_path, limits) => new Worker(bundle.outputFiles[0].text, { eval: true,
      resourceLimits: { maxOldGenerationSizeMb: limits.maxOldGenerationSizeMb, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
      execArgv: ['--require', path.resolve('scripts/document-worker-no-native.cjs')] }), { forbiddenRoots: () => [process.cwd()] });
    const text = Array.from({ length: 20_902 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('');
    const blocks = Array.from({ length: Math.ceil(text.length / 2000) }, (_, i) => ({ type: 'paragraph', content: [{ text: text.slice(i * 2000, (i + 1) * 2000) }] }));
    const rendered = await renderer.render(validateDocumentRequest({ schema_version: 1, path: 'han.pdf', format: 'pdf',
      template: 'report-v1', document: { title: '\u5408\u540c', language: 'zh-Hans', blocks } }), new AbortController().signal, () => true);
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const reader = await getDocument({ data: Uint8Array.from(rendered.bytes), useSystemFonts: false }).promise;
    try {
      expect(reader.numPages).toBe(rendered.stats.pages);
      let all = '';
      for (let page = 1; page <= reader.numPages; page++) all += (await (await reader.getPage(page)).getTextContent()).items.map(item => 'str' in item ? item.str : '').join('');
      expect(new Set([...all].filter(char => char >= '\u4e00' && char <= '\u9fa5')).size).toBe(20_902);
    } finally { await reader.destroy(); }
  }, 120_000);
});

async function pdfTableOperators(bytes: Buffer, pageIndex: number) {
  const pdf = await PDFDocument.load(bytes);
  const contents = pdf.getPage(pageIndex).node.Contents()!;
  const streams = contents instanceof PDFRawStream ? [contents]
    : Array.from({ length: contents.size() }, (_, i) => contents.lookup(i, PDFRawStream));
  const raw = streams.map(stream => Buffer.from(decodePDFRawStream(stream).decode()).toString('ascii')).join('\n');
  return {
    widths: [...raw.matchAll(/^([\d.]+) 0 l$/gm)].map(match => Math.round(Number(match[1]) * 20)),
    sizes: [...raw.matchAll(/^\/DF\d+ ([\d.]+) Tf$/gm)].map(match => Number(match[1])),
  };
}

it('uses the fitted Chinese A4 grid and one size in PDF, keeping exact money values on one baseline', async () => {
  const rendered = await renderPdf(fittedRequest('pdf'), tableFitFonts);
  const operators = await pdfTableOperators(rendered.bytes, 0);
  expect(operators.widths).toEqual([...financialGrid, ...financialGrid]);
  expect([...new Set(operators.sizes)]).toEqual([9.5, 9]);
  const { result: [items] } = await pageText(rendered.bytes, [1]);
  const values = items.filter(item => item.str.startsWith('$'));
  expect(values.map(item => item.str)).toEqual(financialValues);
  expect(new Set(values.map(item => item.y)).size).toBe(1);
  const label = items.filter(item => [...item.str].some(char => financialLabel.includes(char) && char !== ''));
  expect(new Set(label.map(item => item.y)).size).toBeGreaterThan(1);
  expect(label.map(item => item.str).join('')).toBe(financialLabel);
  expect(rendered.fontPlan.map(use => (use as { style: string }).style)).toEqual(['regular', 'bold']);
});

it('keeps a mixed-run token and percentage intact while English prose wraps at spaces in PDF', async () => {
  const rendered = await renderPdf(fittedRequest('pdf', englishTable, 'en'), tableFitFonts);
  const operators = await pdfTableOperators(rendered.bytes, 0);
  expect(operators.widths).toEqual([...englishGrid, ...englishGrid]);
  expect([...new Set(operators.sizes)]).toEqual([10.5, 9]);
  const { result: [items] } = await pageText(rendered.bytes, [1]);
  expect(items.some(item => item.str === '-12.75%')).toBe(true);
  const token = items.filter(item => /[A-Z]{4}/.test(item.str));
  expect(token.map(item => item.str).join('')).toBe(englishToken);
  expect(new Set(token.map(item => item.y)).size).toBe(1);
  const prose = items.slice(items.findIndex(item => item.str.startsWith('Normal')), items.findIndex(item => item.str === '-12.75%'))
    .filter(item => item.str.trim());
  expect(new Set(prose.map(item => item.y)).size).toBeGreaterThan(1);
  expect(prose.map(item => item.str.trim()).join(' ')).toBe(englishProse);
});

const fullColumnToken = 'ABCDEFGHIJ'.repeat(3);
it.each([
  { name: 'English token and tail', language: 'en', first: fullColumnToken, continuation: 'tail' },
  { name: 'two full English tokens', language: 'en', first: fullColumnToken, continuation: fullColumnToken },
  { name: 'zh-Hans currency value', language: 'zh-Hans', first: '12,738,166', continuation: '\u5143' },
])('wraps $name at the origin of a fitted cell without a space-only line', async ({ language, first, continuation }) => {
  const headers = language === 'en' ? ['A', 'B', 'C'] : ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
  // The 12-character value in column C forces rebalancing in the seven-column A4 fixture.
  const row = ['a', `${first} ${continuation}`, language === 'en' ? 'c' : 'x'.repeat(12), ...headers.slice(3)];
  const table = { type: 'table', headers, rows: [row] };
  const rendered = await renderPdf(fittedRequest('pdf', table, language), async (_language, style) => {
    const bytes = Uint8Array.from(pdfTestFont(style === 'bold', continuation)).buffer;
    return [{ bytes, sha256: createHash('sha256').update(new Uint8Array(bytes)).digest('hex'), family: 'UnodeTest' }];
  });
  const { widths } = await pdfTableOperators(rendered.bytes, 0);
  const { result: [items] } = await pageText(rendered.bytes, [1]);
  const origin = items.find(item => item.str === 'B')!;
  const lines = items.filter(item => item.y < origin.y && item.x >= origin.x && item.x < origin.x + widths[1] / 20);
  // With the fixture font, the row starts 23 pt below its header and each line band is 15 pt.
  if (language === 'zh-Hans') {
    const value = `${first} ${continuation}`;
    expect(widths[1]).toBe(value.length * 105 + 160);
    expect(lines.filter(item => item.str.trim())).toEqual([{ str: value, x: origin.x, y: origin.y - 23 }]);
    return;
  }
  expect(widths[1]).toBe(first.length * 105 + 160); // Exactly the first token plus cell padding, in twips.
  expect(lines.filter(item => item.str)).toEqual([
    { str: first, x: origin.x, y: origin.y - 23 },
    { str: continuation, x: origin.x, y: origin.y - 38 },
  ]);
});

it('keeps every amount and its authored unit on the same PDF baseline, including the header and mixed runs', async () => {
  const rendered = await renderPdf(fittedRequest('pdf', quantityTable), quantityFitFonts);
  const { widths } = await pdfTableOperators(rendered.bytes, 0);
  const { result: [items] } = await pageText(rendered.bytes, [1]);
  const labelHeader = items.find(item => item.str.trim() === quantityTable.headers[0])!;
  let left = labelHeader.x + widths[0] / 20;
  const inColumn = (x: number, right: number) => x >= left - 0.001 && x < right - 0.001;
  const header = items.filter(item => item.y >= labelHeader.y && inColumn(item.x, left + widths[1] / 20));
  expect(header.map(item => item.str).join('').trimEnd()).toBe(quantityTable.headers[1]);
  expect(new Set(header.filter(item => item.str.trim()).map(item => item.y))).toEqual(new Set([labelHeader.y]));
  const baselines = new Set<number>();
  for (const [index, value] of quantityValues.entries()) {
    const right = left + widths[index + 1] / 20;
    const parts = items.filter(item => item.y < labelHeader.y && inColumn(item.x, right));
    expect(parts.map(item => item.str).join('').trimEnd()).toBe(value);
    for (const part of parts) if (part.str.trim()) baselines.add(part.y);
    left = right;
  }
  expect(baselines.size).toBe(1);
});

it('keeps the digits together at 8 pt when there is room only for the number', async () => {
  const number = '123' + ',456'.repeat(26);
  const table = { type: 'table', headers: ['A', 'B'], rows: [[`${number} 万元`, 'abc']] };
  const rendered = await renderPdf(fittedRequest('pdf', table), quantityFitFonts);
  const { widths, sizes } = await pdfTableOperators(rendered.bytes, 0);
  expect(sizes[0]).toBe(8);
  expect(widths[0]).toBeGreaterThanOrEqual(number.length * 80 + 160);
  const { result: [items] } = await pageText(rendered.bytes, [1]);
  const numberLine = items.find(item => item.str.trimEnd() === number)!;
  const unitLine = items.find(item => item.str.trim() === '万元')!;
  expect(numberLine).toBeDefined();
  expect(unitLine?.y).toBeLessThan(numberLine.y);
});

it('draws exact currency signs and amounts on one PDF baseline with the authored Chinese font profile', async () => {
  const rendered = await renderPdf(fittedRequest('pdf', currencyTable), currencyFitFonts);
  const { widths } = await pdfTableOperators(rendered.bytes, 0);
  const { result: [items] } = await pageText(rendered.bytes, [1]);
  const label = items.find(item => item.str.trim() === currencyTable.headers[0])!;
  let left = label.x + widths[0] / 20;
  const baselines = new Set<number>();
  for (const [index, value] of currencyValues.entries()) {
    const right = left + widths[index + 1] / 20;
    const parts = items.filter(item => item.y < label.y && item.x >= left - 0.001 && item.x < right - 0.001);
    expect(parts.map(item => item.str).join('').trimEnd()).toBe(value);
    for (const part of parts) if (part.str.trim()) baselines.add(part.y);
    left = right;
  }
  expect(baselines.size).toBe(1);
  expect(rendered.fontPlan).toEqual([
    expect.objectContaining({ language: 'zh-Hans', style: 'regular', script: 'hani' }),
    expect.objectContaining({ language: 'zh-Hans', style: 'bold', script: 'hani' }),
  ]);
});

it.each(['￥', '￡'])('reports an unsupported glyph if the selected PDF font lacks %s', async sign => {
  const table = { type: 'table', headers: ['Amount'], rows: [[sign + '12,738,166']] };
  await expect(renderPdf(fittedRequest('pdf', table), tableFitFonts)).rejects.toMatchObject({ code: 'unsupported-glyph' });
});

it.each([['£ 12,738', ' '], ['＄12,738', ' '], ['(￡ 12,738)', ' ']])
  ('moves a fitting currency amount %s intact to the next paragraph line', async (amount, separator) => {
    const text = 'A'.repeat(82) + separator + amount;
    const rendered = await renderPdf(request([{ type: 'paragraph', content: [{ text }] }], { language: 'zh-Hans' }), currencyFitFonts);
    const { result: [items] } = await pageText(rendered.bytes, [1]);
    expect(items.map(item => item.str.trim()).filter(Boolean)).toEqual(['PROOF', 'A'.repeat(82), amount, '1 / 1']);
    expect(items.find(item => item.str === amount)!.y).toBeLessThan(items.find(item => item.str.startsWith('AAA'))!.y);
  });

it.each([
  ['($12,738 in 2025)', 'A'.repeat(82)],
  ['$5-$10 per unit', 'A'.repeat(80)],
  ['~$12,738', 'A'.repeat(76) + ' about'],
  ['price/$12,738', 'A'.repeat(77)],
])('keeps %s together when it wraps to the next paragraph line', async (tail, firstLine) => {
  const text = firstLine + ' ' + tail;
  const rendered = await renderPdf(request([{ type: 'paragraph', content: [{ text }] }]), tableFitFonts);
  const { result: [items] } = await pageText(rendered.bytes, [1]);
  expect(items.map(item => item.str.trim()).filter(Boolean)).toEqual(['PROOF', firstLine, tail, '1 / 1']);
  expect(items.find(item => item.str === tail)!.y).toBeLessThan(items.find(item => item.str.startsWith('AAA'))!.y);
});

it('wraps prose starting with numbers at ordinary Chinese and English break points', async () => {
  const table = { type: 'table', headers: ['A', 'B', 'C', 'D', 'E', 'F', 'G'],
    rows: [['a', '3 年内完成全部项目', '12 quarterly reports for review', 'abcdefghijklm', 'e', 'f', 'g']] };
  const rendered = await renderPdf(fittedRequest('pdf', table), quantityFitFonts);
  const { widths } = await pdfTableOperators(rendered.bytes, 0);
  const { result: [items] } = await pageText(rendered.bytes, [1]);
  const linesBelow = (title: string, column: number) => {
    const header = items.find(item => item.str === title)!;
    return items.filter(item => item.y < header.y && item.x >= header.x - 0.001 && item.x < header.x + widths[column] / 20 - 0.001 && item.str.trim());
  };
  const chinese = linesBelow('B', 1);
  expect(chinese.length).toBeGreaterThan(1);
  expect(chinese.map(item => item.str.trim()).join('')).toBe('3年内完成全部项目');
  const english = linesBelow('C', 2);
  expect(english.length).toBeGreaterThan(1);
  expect(english.map(item => item.str.trim()).join(' ')).toBe('12 quarterly reports for review');
});

it('uses fitted widths and size for a heading, opening band and repeated header at a page boundary', async () => {
  const before = [...Array.from({ length: 29 }, () => ({ type: 'paragraph', content: [{ text: 'Fill' }] })),
    { type: 'heading', level: 1, content: [{ text: 'FittedHeading' }] }];
  const table = { ...financialTable, rows: Array.from({ length: 6 }, () => financialTable.rows[0]) };
  const rendered = await renderPdf(fittedRequest('pdf', table, 'zh-Hans', before), tableFitFonts);
  expect(rendered.stats.pages).toBe(2);
  const { result: [first, second] } = await pageText(rendered.bytes, [1, 2]);
  const heading = first.find(item => item.str === 'FittedHeading');
  expect(heading).toBeDefined();
  for (const page of [first, second]) {
    const header = page.find(item => item.str === 'Cashflows');
    const value = page.find(item => item.str === financialValues[0]);
    expect(header).toBeDefined();
    expect(value).toBeDefined();
    expect(header!.y).toBeGreaterThan(value!.y);
  }
  expect(heading!.y).toBeGreaterThan(first.find(item => item.str === 'Cashflows')!.y);
});

it('wraps an overlong span at 8 pt while retaining shorter values in its column and adjacent columns', async () => {
  const outlier = 'X'.repeat(105);
  const values = ['A'.repeat(38), 'B'.repeat(38)];
  const table = { type: 'table', headers: ['Label', 'One', 'Two'], rows: [[outlier, ...values], ['Short', ...values]] };
  const rendered = await renderPdf(fittedRequest('pdf', table, 'en'), tableFitFonts);
  expect([...new Set((await pdfTableOperators(rendered.bytes, 0)).sizes)]).toEqual([8, 9]);
  const { result: [items] } = await pageText(rendered.bytes, [1]);
  const outlierLines = items.filter(item => /^X+$/.test(item.str));
  expect(outlierLines.length).toBeGreaterThan(1);
  expect(outlierLines.map(item => item.str).join('')).toBe(outlier);
  for (const text of ['Short', ...values]) expect(items.some(item => item.str === text)).toBe(true);
});

it('gives the last equal PDF column the A4 remainder and keeps an individually unfittable span at 10.5 pt', async () => {
  const outlier = 'X'.repeat(200);
  const table = { type: 'table', headers: ['Label', 'Reference', 'Rate'], rows: [['A', outlier, '-12.75%']] };
  const rendered = await renderPdf(fittedRequest('pdf', table, 'en'), tableFitFonts);
  const operators = await pdfTableOperators(rendered.bytes, 0);
  expect(operators.widths).toEqual([3008, 3008, 3010, 3008, 3008, 3010]);
  expect([...new Set(operators.sizes)]).toEqual([10.5, 9]);
  const { result: [items] } = await pageText(rendered.bytes, [1]);
  const outlierLines = items.filter(item => /^X+$/.test(item.str));
  expect(outlierLines.length).toBeGreaterThan(1);
  expect(outlierLines.map(item => item.str).join('')).toBe(outlier);
  expect(items.some(item => item.str === '-12.75%')).toBe(true);
});
