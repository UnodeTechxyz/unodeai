import * as pdf from 'pdf-lib';
import { DocumentFailure, type DocumentChart, type DocumentText } from './DocumentContracts';
import { chartDataTable, projectCategoryLabels, projectDocumentChart } from './DocumentChartProjection';

type Text = readonly Readonly<DocumentText[number]>[];
interface Measured { width: number; height: number }
type Wrap<L> = (text: Text, width: number, size?: number, bold?: boolean) => Promise<L[]>;
export type ChartMark =
  | { kind: 'rect'; x: number; top: number; width: number; height: number; color: string }
  | { kind: 'segment'; x: number; top: number; x2: number; top2: number; color: string; weight: number; style?: string }
  | { kind: 'marker'; x: number; top: number; color: string; shape: string };
const generated = (text: string): DocumentText => [{ text, bold: false, language: 'en' }];
const total = (lines: Measured[]) => lines.reduce((sum, line) => sum + line.height, 0);

/** Relative, atomic placements in twips; only the shared projection supplies data coordinates. */
export async function layoutPdfChart<L extends Measured>(chart: DocumentChart, index: number, ordinal: number, width: number, wrap: Wrap<L>) {
  const p = projectDocumentChart(chart, index, ordinal);
  const lines: { line: L; x: number; top: number }[] = [];
  const marks: ChartMark[] = [];
  const segment = (x: number, top: number, x2: number, top2: number, color: string, weight = 10, style?: string) =>
    marks.push({ kind: 'segment', x, top, x2, top2, color, weight, style });
  const rect = (x: number, top: number, w: number, h: number, color: string) =>
    marks.push({ kind: 'rect', x, top, width: w, height: h, color });
  const marker = (x: number, top: number, color: string, shape: string) => marks.push({ kind: 'marker', x, top, color, shape });
  // Chart labels are single-line source text; summing bounded wrapped advances measures the full
  // width without constructing an unbounded shaping line for a label longer than the page.
  const measure = async (text: Text, size = 10) => (await wrap(text, width, size)).reduce((sum, line) => sum + line.width, 0);
  const place = (wrapped: L[], x: number, top: number, area: number, align: 'left' | 'center' | 'right' = 'left') => {
    for (const line of wrapped) {
      const offset = align === 'center' ? (area - line.width) / 2 : align === 'right' ? area - line.width : 0;
      lines.push({ line, x: x + Math.floor(offset), top }); top += line.height;
    }
  };
  let y = 0;
  const paragraph = async (text: Text, size = 10, align: 'left' | 'center' = 'left') => {
    const wrapped = await wrap(text, width, size);
    place(wrapped, 0, y, width, align); y += total(wrapped) + 120;
  };
  await paragraph(p.title, 13, 'center');
  // Legend flows in supplied order; a very long series name wraps beside its own swatch.
  let lx = 0; let rowHeight = 0;
  for (const i of p.legend) {
    const s = p.series[i];
    const cell = Math.min(width, await measure(s.label) + 520);
    if (lx + cell > width) { y += rowHeight; lx = 0; rowHeight = 0; }
    const label = await wrap(s.label, cell - 520, 10);
    if (p.kind === 'bar') rect(lx + 40, y + 90, 260, 120, s.color);
    else { segment(lx + 40, y + 150, lx + 300, y + 150, s.color, 20, s.lineStyle); marker(lx + 170, y + 150, s.color, s.marker); }
    place(label, lx + 360, y, cell - 520); rowHeight = Math.max(rowHeight, total(label)); lx += cell;
  }
  y += rowHeight + 120;
  if (p.yLabel) await paragraph(p.yLabel);
  const ticks = await Promise.all(p.generatedTexts.slice(0, p.axis.ticks.length).map(field => wrap(field.text, width, 10)));
  const tickWidth = Math.max(...ticks.flat().map(line => line.width));
  const tickHeight = Math.max(...ticks.map(total));
  const left = tickWidth + 240; const plotWidth = width - left - 100;
  if (plotWidth < 2400) throw new DocumentFailure('layout-unrepresentable', index);
  const labels = projectCategoryLabels(p, plotWidth, await Promise.all(p.categories.map(async c => await measure(c.text) + 80)));
  const plotHeight = Math.max(4200, (p.axis.ticks.length - 1) * (tickHeight + 80));
  const top = y + Math.ceil(tickHeight / 2) + 60; const bottom = top + plotHeight;
  const px = (v: number) => left + v * plotWidth;
  const py = (v: number) => bottom - v * plotHeight;
  for (const [i, tick] of p.axis.ticks.entries()) {
    const ty = py(tick.position);
    segment(left, ty, left + plotWidth, ty, '#d0d0d0');
    place(ticks[i], 0, Math.round(ty - total(ticks[i]) / 2), tickWidth, 'right');
  }
  segment(left, top, left, bottom, '#000000');
  segment(left, bottom, left + plotWidth, bottom, '#000000');
  if (p.zero !== undefined) segment(left, py(p.zero), left + plotWidth, py(p.zero), '#000000');
  for (const s of p.series) {
    if (p.kind === 'bar') {
      for (const point of s.points) if ('width' in point) {
        const x = px(point.x); const w = point.width * plotWidth;
        if (point.zeroMarker) segment(x, py(point.top), x + w, py(point.top), s.color, 20);
        else rect(x, py(point.top), w, (point.top - point.bottom) * plotHeight, s.color);
      }
    } else {
      const points = s.points.flatMap(point => 'y' in point ? [point] : []);
      for (let i = 1; i < points.length; i++) segment(px(points[i - 1].x), py(points[i - 1].y), px(points[i].x), py(points[i].y), s.color, 20, s.lineStyle);
      for (const point of points) marker(px(point.x), py(point.y), s.color, s.marker);
    }
  }
  y = bottom + Math.ceil(tickHeight / 2) + 120;
  let labelHeight = 0;
  for (const [j, i] of labels.labelIndices.entries()) {
    // Redistribute the final partial interval among label cells. The point's center always
    // lies within its cell; clamp text to the cell rather than overlap a neighboring label.
    // This also leaves the first label room when thousands of line points share the plot.
    const cell = plotWidth / labels.labelIndices.length;
    const start = j * cell;
    const wrapped = await wrap(p.categories[i].text, Math.floor(cell - 20), 10);
    let labelTop = y;
    for (const line of wrapped) {
      const x = Math.max(start + 10, Math.min(start + cell - 10 - line.width, p.categories[i].x * plotWidth - line.width / 2));
      place([line], left + x, labelTop, line.width); labelTop += line.height;
    }
    labelHeight = Math.max(labelHeight, total(wrapped));
  }
  y += labelHeight + 120;
  if (p.xLabel) await paragraph(p.xLabel, 10, 'center');
  const captionStart = y;
  for (const caption of p.captions) await paragraph(caption);
  // Check relative placements before serialization; this is a layout check, not a PDF read-back.
  const inGroup = (x: number, top: number) => Number.isFinite(x) && Number.isFinite(top)
    && x >= 0 && x <= width && top >= 0 && top <= y;
  if (marks.some(mark => !inGroup(mark.x, mark.top)
      || (mark.kind === 'rect' && (mark.width < 0 || mark.height < 0 || !inGroup(mark.x + mark.width, mark.top + mark.height)))
      || (mark.kind === 'segment' && !inGroup(mark.x2, mark.top2))
      || (mark.kind === 'marker' && (!inGroup(mark.x - 50, mark.top - 50) || !inGroup(mark.x + 50, mark.top + 50)))))
    throw new DocumentFailure('layout-unrepresentable', index);
  return { lines, marks, height: y, captionStart, projection: p };
}

/** The existing table flow owns pagination; width decisions use actual shaped header and cell widths. */
export async function pdfChartTable<L extends Measured>(chart: DocumentChart, p: ReturnType<typeof projectDocumentChart>, width: number, wrap: Wrap<L>) {
  if (!p.dataTableRequested) return undefined;
  const headers = [generated('Category'), ...chart.series.map(s => s.label)];
  const rows = chart.categories.map((cat, i) => [cat, ...p.series.map(s => generated(s.tokens[i]))]);
  const widths = await Promise.all(headers.map(async (header, i) => {
    let max = (await wrap(header, width, 10.5, true)).reduce((sum, line) => sum + line.width, 0);
    for (const row of rows) max = Math.max(max, (await wrap(row[i], width)).reduce((sum, line) => sum + line.width, 0));
    return max + 160;
  }));
  if (chartDataTable(chart, width, widths) === 'wide') {
    // Give each column its measured minimum; distribute the spare width deterministically.
    const spare = width - widths.reduce((sum, w) => sum + w, 0);
    return { headers, rows, widths: widths.map(w => w + Math.floor(spare / widths.length)) };
  }
  return { headers: ['Category #', 'Category', 'Series #', 'Series', 'Value'].map(generated),
    rows: chart.categories.flatMap((cat, i) => chart.series.map((s, j) => [generated(String(i + 1)), cat, generated(String(j + 1)), s.label, generated(p.series[j].tokens[i])])),
    widths: [.13, .27, .13, .27, .20].map(fraction => Math.floor(width * fraction)) };
}

export function drawChartMark(target: pdf.PDFPage, mark: ChartMark, height: number) {
  const x = mark.x / 20; const y = (height - mark.top) / 20;
  const color = pdf.rgb(...[1, 3, 5].map(i => parseInt(mark.color.slice(i, i + 2), 16) / 255) as [number, number, number]);
  if (mark.kind === 'rect') {
    target.pushOperators(pdf.pushGraphicsState(), pdf.setFillingColor(color), pdf.rectangle(x, y - mark.height / 20, mark.width / 20, mark.height / 20), pdf.fill(), pdf.popGraphicsState());
  } else if (mark.kind === 'segment') {
    const dash = ({ dash: [5, 3], dot: [1, 3], 'dash-dot': [5, 3, 1, 3] } as Record<string, number[]>)[mark.style ?? ''] ?? [];
    target.pushOperators(pdf.pushGraphicsState(), pdf.setStrokingColor(color), pdf.setLineWidth(mark.weight / 20), pdf.setDashPattern(dash, 0),
      pdf.moveTo(x, y), pdf.lineTo(mark.x2 / 20, (height - mark.top2) / 20), pdf.stroke(), pdf.popGraphicsState());
  } else {
    const r = 2.5;
    if (mark.shape === 'circle') {
      target.drawCircle({ x, y, size: r, color, borderWidth: 0 });
    } else {
      const vertices = mark.shape === 'triangle' ? [[0, r], [-r, -r], [r, -r]]
        : mark.shape === 'diamond' ? [[0, r], [-r, 0], [0, -r], [r, 0]] : [[-r, r], [-r, -r], [r, -r], [r, r]];
      target.pushOperators(pdf.pushGraphicsState(), pdf.setFillingColor(color), pdf.moveTo(x + vertices[0][0], y + vertices[0][1]),
        ...vertices.slice(1).map(([dx, dy]) => pdf.lineTo(x + dx, y + dy)), pdf.closePath(), pdf.fill(), pdf.popGraphicsState());
    }
  }
}
