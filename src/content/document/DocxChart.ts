import { StandardFontEmbedder, StandardFonts } from 'pdf-lib';
import { columnName } from '../WorkbookPage';
import { chartCachePoints, chartSheetRow, type ChartSheetCell } from '../../office/ChartXmlPrimitives';
import { BASE_STYLES, DECLARATION, MAIN, newWorkbookMembers } from '../../office/NewWorkbookMembers';
import { documentFontHint } from './DocumentLanguage';
import { DocumentFailure, type DocumentRun, type DocumentChart, type DocumentText } from './DocumentContracts';
import { chartDataTable, projectCategoryLabels, type projectDocumentChart } from './DocumentChartProjection';

export type ChartProjection = ReturnType<typeof projectDocumentChart>;
export const C = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
export const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
export const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const sheetName = 'ChartData';
const val = (tag: string, value: string | number) => `<c:${tag} val="${value}"/>`;

export function chartWorkbookMembers(p: ChartProjection): Map<string, string | Uint8Array> {
  const rows: ChartSheetCell[][] = [['Category', ...p.series.map(s => s.plain)],
    ...p.categories.map((category, k) => [category.plain, ...p.series.map(s => s.values[k])])];
  const files = new Map<string, string | Uint8Array>(newWorkbookMembers([sheetName], BASE_STYLES, '2000-01-01T00:00:00Z'));
  files.set('xl/worksheets/sheet1.xml', `${DECLARATION}<worksheet xmlns="${MAIN}"><dimension ref="A1:${columnName(rows[0].length)}${rows.length}"/><sheetData>${rows.map((row, i) => chartSheetRow(row, i + 1)).join('')}</sheetData></worksheet>`);
  return files;
}

function font(run: Readonly<DocumentRun>) {
  return `<a:latin typeface="Arial"/><a:ea typeface="${esc(documentFontHint(run.language))}"/><a:cs typeface="Arial"/>`;
}
function title(text: readonly Readonly<DocumentRun>[]) {
  return `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p>${text.map(run => `<a:r><a:rPr lang="${esc(run.language)}" b="${run.bold ? 1 : 0}">${font(run)}</a:rPr><a:t>${esc(run.text)}</a:t></a:r>`).join('')}</a:p></c:rich></c:tx><c:layout/><c:overlay val="0"/></c:title>`;
}
function textProperties(run: Readonly<DocumentRun>) {
  return `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr lang="${esc(run.language)}" sz="1000" b="${run.bold ? 1 : 0}">${font(run)}</a:defRPr></a:pPr><a:endParaRPr lang="${esc(run.language)}"/></a:p></c:txPr>`;
}
function labelHint(texts: readonly (readonly Readonly<DocumentRun>[])[]) {
  const runs = texts.flat();
  return runs.find(run => documentFontHint(run.language) !== 'Arial') ?? runs[0];
}
function reference(role: string, col: number, first: number, values: readonly ChartSheetCell[], numeric = false) {
  const last = first + values.length - 1;
  const column = columnName(col);
  const formula = `${sheetName}!$${column}$${first}${role === 'tx' ? '' : `:$${column}$${last}`}`;
  const type = numeric ? 'num' : 'str';
  return `<c:${role}><c:${type}Ref><c:f>${formula}</c:f><c:${type}Cache>${numeric ? '<c:formatCode>General</c:formatCode>' : ''}${val('ptCount', values.length)}${chartCachePoints(values)}</c:${type}Cache></c:${type}Ref></c:${role}>`;
}
export function chartPartXml(p: ChartProjection, categoryLabelInterval: number): string {
  const catId = p.ordinal * 2 + 100; const valId = catId + 1;
  const line = p.kind === 'line';
  const series = p.series.map(s => {
    const solid = `<a:solidFill><a:srgbClr val="${s.color.slice(1)}"/></a:solidFill>`;
    const dash = ({ solid: 'solid', dash: 'dash', dot: 'dot', 'dash-dot': 'dashDot' })[s.lineStyle] ?? 'solid';
    const shape = line ? `<c:spPr><a:ln w="25400">${solid}<a:prstDash val="${dash}"/></a:ln></c:spPr><c:marker>${val('symbol', s.marker)}${val('size', 5)}<c:spPr>${solid}</c:spPr></c:marker>`
      : `<c:spPr>${solid}</c:spPr>${val('invertIfNegative', 0)}`;
    return `<c:ser>${val('idx', s.index)}${val('order', s.index)}${reference('tx', s.index + 2, 1, [s.plain])}${shape}${reference('cat', 1, 2, p.categories.map(c => c.plain))}${reference('val', s.index + 2, 2, s.values, true)}${line ? val('smooth', 0) : ''}</c:ser>`;
  }).join('');
  const axisIds = val('axId', catId) + val('axId', valId);
  const group = line ? `<c:lineChart>${val('grouping', 'standard')}${val('varyColors', 0)}${series}${val('marker', 1)}${val('smooth', 0)}${axisIds}</c:lineChart>`
    : `<c:barChart>${val('barDir', 'col')}${val('grouping', 'clustered')}${val('varyColors', 0)}${series}${val('gapWidth', p.gapWidth)}${val('overlap', p.overlap)}${axisIds}</c:barChart>`;
  const catAxis = `<c:catAx>${val('axId', catId)}<c:scaling>${val('orientation', 'minMax')}</c:scaling>${val('delete', 0)}${val('axPos', 'b')}${p.xLabel ? title(p.xLabel) : ''}${val('majorTickMark', 'none')}${val('minorTickMark', 'none')}${val('tickLblPos', 'low')}${textProperties(labelHint(p.categories.map(c => c.text)))}${val('crossAx', valId)}${val('crosses', 'autoZero')}${val('auto', 0)}${val('lblAlgn', 'ctr')}${val('lblOffset', 100)}${val('tickLblSkip', categoryLabelInterval)}${val('tickMarkSkip', categoryLabelInterval)}</c:catAx>`;
  const valueAxis = `<c:valAx>${val('axId', valId)}<c:scaling>${val('orientation', 'minMax')}${val('max', p.axis.max)}${val('min', p.axis.min)}</c:scaling>${val('delete', 0)}${val('axPos', 'l')}<c:majorGridlines/>${p.yLabel ? title(p.yLabel) : ''}<c:numFmt formatCode="General" sourceLinked="0"/>${val('majorTickMark', 'out')}${val('minorTickMark', 'none')}${val('tickLblPos', 'nextTo')}${val('crossAx', catId)}${val('crosses', 'autoZero')}${val('crossBetween', 'between')}${val('majorUnit', p.axis.majorUnit)}</c:valAx>`;
  return `${declaration}<c:chartSpace xmlns:c="${C}" xmlns:a="${A}" xmlns:r="${R}">${val('lang', esc(p.title[0].language))}<c:chart>${title(p.title)}<c:plotArea><c:layout/>${group}${catAxis}${valueAxis}</c:plotArea><c:legend>${val('legendPos', 'b')}<c:layout/>${val('overlay', 0)}${textProperties(labelHint(p.series.map(s => s.label)))}</c:legend>${val('plotVisOnly', 1)}${val('dispBlanksAs', 'gap')}</c:chart><c:externalData r:id="rIdWorkbook">${val('autoUpdate', 0)}</c:externalData></c:chartSpace>`;
}

// Word owns the exact reader-side font selection. Use Arial-compatible AFM advances at the
// explicit 10pt table size, and reserve two em for unsupported glyphs (not a clipped text estimate).
let regular: StandardFontEmbedder | undefined; let bold: StandardFontEmbedder | undefined;
function measure(text: readonly Readonly<DocumentRun>[], heading = false): number {
  regular ??= StandardFontEmbedder.for(StandardFonts.Helvetica as unknown as Parameters<typeof StandardFontEmbedder.for>[0]);
  bold ??= StandardFontEmbedder.for(StandardFonts.HelveticaBold as unknown as Parameters<typeof StandardFontEmbedder.for>[0]);
  let width = 0;
  for (const run of text) {
    const face = heading || run.bold ? bold : regular;
    for (const char of run.text) width += face.encoding.canEncodeUnicodeCodePoint(char.codePointAt(0)!) ? face.widthOfTextAtSize(char, 10) * 20 : 400;
  }
  return Math.ceil(width) + 200;
}
const generated = (text: string): DocumentText => [{ text, language: 'en', bold: false }];
export function chartTable(p: ChartProjection, chart: DocumentChart, width: number) {
  if (!p.dataTableRequested) return undefined;
  const headers: DocumentText[] = [generated('Category'), ...chart.series.map(s => s.label)];
  const rows = chart.categories.map((cat, k) => [cat, ...p.series.map(s => generated(s.tokens[k]))]);
  const widths = headers.map((header, i) => rows.reduce((max, row) => Math.max(max, measure(row[i])), measure(header, true)));
  if (chartDataTable(chart, width, widths) === 'wide') return { headers, rows, widths };
  const longHeaders = ['Category #', 'Category', 'Series #', 'Series', 'Value'].map(generated);
  const longRows = chart.categories.flatMap((cat, k) => chart.series.map((s, j) => [generated(String(k + 1)), cat, generated(String(j + 1)), s.label, generated(p.series[j].tokens[k])]));
  return { headers: longHeaders, rows: longRows, widths: [Math.floor(width * .13), Math.floor(width * .27), Math.floor(width * .13), Math.floor(width * .27), width - 2 * (Math.floor(width * .13) + Math.floor(width * .27))] };
}

export function chartLayout(p: ChartProjection, width: number, bodyHeight: number) {
  // Word owns actual line layout; budget measured text around a minimum plot, not a fixed crop.
  const lines = (text: readonly Readonly<DocumentRun>[], available: number) => Math.max(1, Math.ceil(measure(text) / available));
  const tickWidth = p.axis.ticks.reduce((max, tick) => Math.max(max, measure(generated(tick.text))), 0);
  const plotWidth = width - tickWidth - 700;
  if (plotWidth < 2400) throw new DocumentFailure('layout-unrepresentable', p.blockIndex);
  const measuredWidths = p.categories.map(category => measure(category.text));
  const labels = projectCategoryLabels(p, plotWidth, measuredWidths);
  const categoryLines = labels.labelIndices.reduce((max, i) => Math.max(max, Math.ceil(measuredWidths[i] / labels.labelWidth)), 1);
  const legendWidth = p.series.reduce((sum, series) => sum + measure(series.label) + 400, 0);
  const titleLines = lines(p.title, width) + (p.xLabel ? lines(p.xLabel, width) : 0) + (p.yLabel ? lines(p.yLabel, width) : 0);
  const height = Math.max(6000, 4200 + 360 * (titleLines + categoryLines + Math.ceil(legendWidth / width)));
  const captionHeight = p.captions.reduce((sum, caption) => sum + 420 * lines(caption, width), 0);
  if (height + captionHeight + 120 > bodyHeight) throw new DocumentFailure('layout-unrepresentable', p.blockIndex);
  return { height, categoryLabelInterval: labels.categoryLabelInterval };
}

export function chartDrawing(p: ChartProjection, width: number, height: number): string {
  const cx = width * 635; const cy = height * 635;
  return `<w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="${A}" xmlns:c="${C}" distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${p.ordinal}" name="Chart ${p.ordinal}"/><wp:cNvGraphicFramePr/><a:graphic><a:graphicData uri="${C}"><c:chart r:id="rIdChart${p.ordinal}"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
}
