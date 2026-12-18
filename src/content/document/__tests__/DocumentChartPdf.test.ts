import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { PDFDocument, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { renderPdf } from '../PdfRenderer';
import { DOCUMENT_LAYOUT_POLICY } from '../DocumentLayoutAdmission';
import { documentReceiptText, parseDocumentReceipt } from '../DocumentWrite';
import type { CanonicalDocumentRequest, DocumentChart, DocumentBlock, DocumentText } from '../DocumentContracts';
import { pdfTestFont } from './pdfTestFont';

const t = (text: string, language = 'en', bold = false): DocumentText => [{ text, language, bold }];
const sample = (kind: 'bar' | 'line' = 'bar'): DocumentChart => ({
  type: 'chart', kind, title: [...t('Quarterly chart '), ...t('\u65e5\u672c', 'ja', true)],
  categories: [t('Q1'), t('\u65e5\u672c\u8a9e', 'ja'), t('\u5b63\u5ea6', 'zh-Hans'), t('Q1')],
  series: [{ label: t('Alpha'), values: [-2.5, 0, 3.25, 3.25] }, { label: t('Beta'), values: [1, 1, 1, 1] }],
  x_label: t('Period'), y_label: t('Value'), source_note: t('Supplied note \u5b63\u5ea6', 'zh-Hans', true),
});
const fonts = async (_language: string, style: 'regular' | 'bold') => {
  const bytes = Uint8Array.from(pdfTestFont(style === 'bold', '\u65e5\u672c\u8a9e\u5b63\u5ea6')).buffer;
  return [{ bytes, sha256: createHash('sha256').update(new Uint8Array(bytes)).digest('hex'), family: 'UnodeTest' }];
};
const request = (blocks: DocumentBlock[], extra = {}): CanonicalDocumentRequest => ({
  schema_version: 1, path: 'chart.pdf', format: 'pdf', template: 'report-v1', document: { page: 'a4', language: 'en', blocks, ...extra },
});
const render = (blocks: DocumentBlock[], extra = {}) => renderPdf(request(blocks, extra), fonts);
const compact = (text: string) => text.replace(/\s/g, '');
type Shape = { color: string; points: number[][]; rect?: number[]; curves: number[][]; paint: string };
// Parse actual decoded page-content operators, not placements or projection. Colors identify the
// grid, baseline and two series; all coordinates below are PDF points in page space.
async function inspect(bytes: Buffer) {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const reader = await getDocument({ data: Uint8Array.from(bytes), useSystemFonts: false }).promise;
  try {
    return await Promise.all(pdf.getPages().map(async (page, i) => {
      const contents = page.node.Contents()!;
      const streams = contents instanceof PDFRawStream ? [contents] : Array.from({ length: contents.size() }, (_, j) => contents.lookup(j, PDFRawStream));
      const raw = streams.map(stream => Buffer.from(decodePDFRawStream(stream).decode()).toString('ascii')).join('\n');
      expect(raw).not.toMatch(/\bDo\b/);
      const shapes: Shape[] = [];
      let color = ''; const stack: string[] = [];
      let points: number[][] = []; let curves: number[][] = []; let rect: number[] | undefined;
      for (const line of raw.split('\n')) {
        const tokens = line.trim().split(/\s+/); const op = tokens.pop(); const a = tokens.map(Number);
        if (op === 'q') stack.push(color);
        if (op === 'Q') color = stack.pop() ?? '';
        if (op === 'rg' || op === 'RG') color = a.map(n => Math.round(n * 255).toString(16).padStart(2, '0')).join('');
        if (op === 'm') points = [a];
        if (op === 'l') points.push(a);
        if (op === 'c') curves.push(a);
        if (op === 're') rect = a;
        if (op === 'f' || op === 'S' || op === 'B') {
          shapes.push({ color, points, curves, rect, paint: op }); points = []; curves = []; rect = undefined;
        }
      }
      const content = await (await reader.getPage(i + 1)).getTextContent();
      const text = compact(content.items.map(item => 'str' in item ? item.str : '').join(''));
      return { raw, shapes, text };
    }));
  } finally { await reader.destroy(); }
}
const blue = '2563eb'; const orange = 'c2410c';
const close = (actual: number, expected: number) => expect(Math.abs(actual - expected)).toBeLessThanOrEqual(.050001);
const pair = (actual: number[], expected: number[]) => { expect(actual).toHaveLength(expected.length); actual.forEach((v, i) => close(v, expected[i])); };
function bounds(shapes: Shape[]) {
  const grid = shapes.filter(s => s.color === 'd0d0d0');
  expect(grid.length).toBeGreaterThan(1);
  const [left, bottom] = grid[0].points[0]; const right = grid[0].points[1][0];
  const top = grid.at(-1)!.points[0][1];
  expect(top).toBeGreaterThan(bottom);
  return { left, bottom, right, top, w: right - left, h: top - bottom, grid };
}
const markers = (shapes: Shape[], color: string) => shapes.filter(s => s.color === color && s.paint === 'f' && s.curves.length === 4)
  .map(s => [s.points[0][0] + 2.5, s.points[0][1]]);
const segments = (shapes: Shape[], color: string) => shapes.filter(s => s.paint === 'S' && s.color === color);
const bars = (shapes: Shape[], color: string) => shapes.filter(s => s.color === color && s.rect && s.paint === 'f').map(s => s.rect!);

it('emits signed grouped bars and zero marks at independent coordinates with Unicode text', async () => {
  const chart = sample(); const rendered = await render([chart]);
  const [page] = await inspect(rendered.bytes);
  const b = bounds(page.shapes); const zero = b.bottom + b.h / 2;
  expect(b.grid).toHaveLength(5);
  b.grid.forEach((g, i) => close(g.points[0][1], b.bottom + b.h * i / 4));
  const baseline = page.shapes.filter(s => s.color === '000000' && s.points.length === 2 && Math.abs(s.points[0][1] - zero) < .05);
  expect(baseline).toHaveLength(1); pair(baseline[0].points[0], [b.left, zero]); pair(baseline[0].points[1], [b.right, zero]);
  const barWidth = b.w / 4 / 2.75;
  for (const [j, color] of [blue, orange].entries()) {
    const actual = bars(page.shapes, color);
    expect(actual[0]).toHaveLength(4); // legend swatch first
    const expected = chart.series[j].values.flatMap((v, i) => v === 0 ? [] : [[b.left + b.w * (i + .5) / 4 + (j - 1) * barWidth,
      zero + Math.min(0, v) * b.h / 8, barWidth, Math.abs(v) * b.h / 8]]);
    expect(actual.slice(1)).toHaveLength(expected.length);
    actual.slice(1).forEach((r, i) => pair(r, expected[i]));
  }
  const [zeroMark] = segments(page.shapes, blue);
  pair(zeroMark.points[0], [b.left + b.w * 1.5 / 4 - barWidth, zero]);
  pair(zeroMark.points[1], [b.left + b.w * 1.5 / 4, zero]);
  expect(bars(page.shapes, blue)[1][1]).toBeLessThan(zero);
  for (const label of ['Quarterly chart \u65e5\u672c', 'Alpha', 'Beta', 'Q1', '\u65e5\u672c\u8a9e', '\u5b63\u5ea6', 'Period', 'Value', '-4', '-2', '0', '2', '4', 'Source note (supplied): Supplied note \u5b63\u5ea6', 'Data: supplied'])
    expect(page.text).toContain(compact(label));
  expect(page.text.indexOf('Alpha')).toBeLessThan(page.text.indexOf('Beta'));
  expect(page.text.match(/Q1/g)).toHaveLength(2);
  expect((await render([chart])).bytes.equals(rendered.bytes)).toBe(true);
  expect(rendered.fontPlan).toContainEqual(expect.objectContaining({ language: 'ja', style: 'bold' }));
});

it('emits every line segment in original category order and every point marker', async () => {
  const chart = sample('line'); const [page] = await inspect((await render([chart])).bytes);
  const b = bounds(page.shapes);
  for (const [j, color] of [blue, orange].entries()) {
    const expected = chart.series[j].values.map((v, i) => [b.left + b.w * (i + .5) / 4, b.bottom + b.h * (v + 4) / 8]);
    const actualSegments = segments(page.shapes, color).slice(1);
    const actualMarkers = markers(page.shapes, color).slice(1);
    expect(actualSegments).toHaveLength(3); expect(actualMarkers).toHaveLength(4);
    actualSegments.forEach((s, i) => { pair(s.points[0], expected[i]); pair(s.points[1], expected[i + 1]); });
    actualMarkers.forEach((point, i) => pair(point, expected[i]));
  }
  expect(page.text).toContain('Q1\u65e5\u672c\u8a9e\u5b63\u5ea6Q1');
});

it('keeps all zero anchors, singleton and negative constant line markers on nondegenerate axes', async () => {
  const charts: DocumentChart[] = [
    { ...sample(), series: [{ label: t('Zero'), values: [0, 0, 0, 0] }] },
    { ...sample('line'), categories: [t('Only')], series: [{ label: t('Single'), values: [-3] }] },
    { ...sample('line'), series: [{ label: t('Constant'), values: [-3, -3, -3, -3] }] },
  ];
  for (const [i, chart] of charts.entries()) {
    const [page] = await inspect((await render([chart])).bytes); const b = bounds(page.shapes);
    if (i === 0) {
      expect(bars(page.shapes, blue)).toHaveLength(1);
      const marks = segments(page.shapes, blue); expect(marks).toHaveLength(4);
      marks.forEach((mark, j) => {
        const center = b.left + b.w * (j + .5) / 4; const half = b.w / 4 / 1.75 / 2;
        pair(mark.points[0], [center - half, b.bottom]); pair(mark.points[1], [center + half, b.bottom]);
      });
    } else {
      const points = markers(page.shapes, blue).slice(1); expect(points).toHaveLength(chart.categories.length);
      points.forEach((point, j) => pair(point, [b.left + b.w * (j + .5) / points.length, b.bottom + b.h / 2]));
      expect(segments(page.shapes, blue).slice(1)).toHaveLength(points.length - 1);
    }
  }
});

it('emits every dense point but only labels at the independent category interval', async () => {
  for (const [kind, n] of [['bar', 36], ['line', 120]] as const) {
    const labels = Array.from({ length: n }, (_, i) => 'Cat' + String(i).padStart(3, '0') + 'XYZ');
    const chart = { ...sample(kind), categories: labels.map(label => t(label)), series: [{ label: t('Dense'), values: labels.map((_, i) => i) }] };
    const [page] = await inspect((await render([chart])).bytes); const b = bounds(page.shapes);
    // Original synthetic SFNT advances: 500/1000 em at 10pt, plus 80 twip label separation.
    const k = Math.ceil((labels[0].length * 5 + 4) / (b.w / n));
    expect(k).toBeGreaterThan(1);
    labels.forEach((label, i) => expect(page.text.includes(label)).toBe(i % k === 0));
    if (kind === 'bar') {
      expect(bars(page.shapes, blue).slice(1)).toHaveLength(n - 1);
      expect(segments(page.shapes, blue)).toHaveLength(1);
    } else {
      expect(markers(page.shapes, blue).slice(1)).toHaveLength(n);
      expect(segments(page.shapes, blue).slice(1)).toHaveLength(n - 1);
    }
  }
});

it('keeps a 10000-point line drawable with single-glyph repeated labels', async () => {
  const n = 10_000;
  const chart = { ...sample('line'), categories: Array.from({ length: n }, () => t('Z')),
    series: [{ label: t('Dense'), values: Array.from({ length: n }, (_, i) => i % 2) }] };
  const [page] = await inspect((await render([chart])).bytes);
  const b = bounds(page.shapes);
  const k = Math.ceil(9 / (b.w / n));
  const points = markers(page.shapes, blue).slice(1);
  expect(points).toHaveLength(n);
  expect(segments(page.shapes, blue).slice(1)).toHaveLength(n - 1);
  expect(page.text.match(/Z/g)).toHaveLength(Math.ceil(n / k));
  pair(points[0], [b.left + b.w * .5 / n, b.bottom]);
  pair(points[n - 1], [b.left + b.w * (n - .5) / n, b.top]);
});

it('moves title plot and supplied caption together near a page boundary with headers and footers', async () => {
  const blocks: DocumentBlock[] = Array.from({ length: 17 }, () => ({ type: 'paragraph', content: t('Filler') }));
  const chart = sample();
  const pages = await inspect((await render([...blocks, chart], { header: t('Header proof'), footer: t('Footer proof') })).bytes);
  expect(pages).toHaveLength(2);
  for (const [i, page] of pages.entries()) {
    expect(page.text).toContain('Headerproof'); expect(page.text).toContain('Footerproof' + (i + 1) + '/2');
  }
  expect(pages[0].text).not.toContain('Quarterlychart');
  expect(pages[0].shapes).toHaveLength(0);
  expect(pages[1].text).toContain('Quarterlychart');
  expect(pages[1].text).toContain('Sourcenote(supplied):Suppliednote\u5b63\u5ea6');
  expect(pages[1].text).toContain('Data:supplied');
  expect(bars(pages[1].shapes, blue)).toHaveLength(4);
});

it('wraps long labels without clipping and rejects an impossible atomic group at its block index', async () => {
  const label = 'LongCategory'.repeat(30); const legend = 'LongLegend'.repeat(35);
  const chart = { ...sample(), categories: [t(label)], series: [{ label: t(legend), values: [2] }] };
  const [page] = await inspect((await render([chart])).bytes);
  expect(page.text).toContain(label); expect(page.text).toContain(legend);
  await expect(render([{ type: 'paragraph', content: t('First') }, { ...chart, source_note: t('Impossible '.repeat(2000)) }]))
    .rejects.toMatchObject({ code: 'layout-unrepresentable', blockIndex: 1 });
});

it('flows only requested exact tables with repeated wide headers and a long fallback', async () => {
  const labels = Array.from({ length: 70 }, (_, i) => 'C' + String(i).padStart(3, '0'));
  const chart = { ...sample('line'), categories: labels.map(label => t(label)), series: [{ label: t('ExactSeries'), values: labels.map((_, i) => i + .125) }] };
  for (const enabled of [undefined, false]) {
    const pages = await inspect((await render([{ ...chart, data_table: enabled }])).bytes);
    expect(pages).toHaveLength(1); expect(pages[0].text).not.toContain('CategoryExactSeries'); expect(pages[0].text).not.toContain('69.125');
  }
  const pages = await inspect((await render([{ ...chart, data_table: true }])).bytes);
  expect(pages.length).toBeGreaterThan(1);
  const tablePages = pages.filter(page => page.text.includes('CategoryExactSeries'));
  expect(tablePages.length).toBeGreaterThan(1); expect(tablePages).toHaveLength(pages.length);
  const text = tablePages.map(page => page.text).join('');
  labels.forEach((label, i) => expect(text).toContain(label + String(i + .125)));
  const wide = { ...sample(), categories: [t('One')], series: [{ label: t('Large'.repeat(30)), values: [1.23456789] }], data_table: true };
  const longPages = await inspect((await render([wide])).bytes);
  expect(longPages.map(page => page.text).join('')).toContain('Category#CategorySeries#SeriesValue');
  expect(longPages.map(page => page.text).join('')).toContain('1.23456789');
});

it('states that the emitted PDF was not independently output checked in the receipt', async () => {
  const { stats, bytes } = await render([sample()]);
  const receipt = parseDocumentReceipt({ ...stats, kind: 'document-written', version: 1, path: 'chart.pdf', bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'), effect: 'created', layoutAdmissionPolicy: DOCUMENT_LAYOUT_POLICY, layoutWarnings: [] })!;
  expect(receipt).toBeDefined();
  expect(receipt.charts).toBe(1);
  expect(documentReceiptText(receipt)).toContain('Chart output check in the PDF was not performed.');
});

it('fits localized chart text in a bare zh PDF with ASCII-only authored text and repeats exact table headers', async () => {
  const prefix = '来源说明（由作者提供）：';
  const supplied = '数据：由作者提供';
  const longHeader = '类别编号类别系列编号系列数值';
  const labels = Array.from({ length: 70 }, (_, i) => 'C' + String(i).padStart(3, '0'));
  const values = labels.map((_, i) => [11464349.5, 2.4497017, -1e-8, 25000000][i % 4]);
  const chart: DocumentChart = { type: 'chart', kind: 'line', title: t('Chart Title'), source_note: t('Author Note'),
    categories: labels.map(label => t(label)), series: [{ label: t('ExactSeries'), values }], data_table: true };
  const localFonts = async (language: string, style: 'regular' | 'bold') => {
    const bytes = Uint8Array.from(pdfTestFont(style === 'bold', language === 'zh-Hans' ? prefix + supplied + longHeader : '')).buffer;
    return [{ bytes, sha256: createHash('sha256').update(new Uint8Array(bytes)).digest('hex'), family: 'UnodeTest' }];
  };
  const rendered = await renderPdf(request([chart], { language: 'zh' }), localFonts);
  expect(rendered.fontPlan).toEqual(expect.arrayContaining([
    expect.objectContaining({ language: 'zh-Hans', style: 'regular' }),
    expect.objectContaining({ language: 'zh-Hans', style: 'bold' }),
  ]));
  const pages = await inspect(rendered.bytes);
  expect(pages.length).toBeGreaterThan(1);
  const first = pages[0];
  expect(first.shapes.some(shape => shape.color === blue)).toBe(true);
  expect(first.text).toContain('25,000,000');
  expect(first.text.indexOf('ChartTitle')).toBeLessThan(first.text.indexOf(prefix));
  expect(first.text).toContain(prefix + 'AuthorNote' + supplied + '类别ExactSeries');
  expect(pages.every(page => page.text.includes('类别ExactSeries'))).toBe(true);
  const text = pages.map(page => page.text).join('');
  expect(text).toContain('C00011,464,349.5');
  expect(text).toContain('C0012.4497017');
  expect(text).toContain('C002-1e-8');

  const long = { ...chart, series: [{ label: t('Large'.repeat(30)), values }] };
  const longPages = await inspect((await renderPdf(request([long], { language: 'zh' }), localFonts)).bytes);
  expect(longPages.length).toBeGreaterThan(1);
  expect(longPages.every(page => page.text.includes(longHeader))).toBe(true);
  const longText = longPages.map(page => page.text).join('');
  for (const token of ['11,464,349.5', '2.4497017', '-1e-8']) expect(longText).toContain(token);
});

it('preserves the full chartless PDF receipt object and text', async () => {
  const { stats, bytes } = await render([{ type: 'paragraph', content: t('Plain paragraph') }]);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const raw = { ...stats, kind: 'document-written', version: 1, path: 'plain.pdf', bytes: bytes.length,
    sha256, effect: 'created', layoutAdmissionPolicy: DOCUMENT_LAYOUT_POLICY, layoutWarnings: [] };
  const receipt = parseDocumentReceipt(raw)!;
  expect(stats).not.toHaveProperty('charts');
  expect(receipt).not.toHaveProperty('charts');
  expect(receipt).toEqual(raw);
  expect(documentReceiptText(receipt)).toBe([
    'Document written: plain.pdf',
    'Format: pdf; template: report-v1',
    `Size: ${bytes.length} bytes; SHA-256: ${sha256}`,
    'Effect: created',
    'Blocks: 1; headings: 0; clauses: 0; tables: 0',
    'Pages: 1',
    'Saving a document is not a reader-layout check.',
  ].join('\n'));
});
