import { DocumentFailure, type DocumentBlock, type DocumentText } from './DocumentContracts';
import { admitDocumentText, isCjkLineBreakCluster, isDocumentLineBreak, type DocumentCluster } from './DocumentLayoutAdmission';
import { clusterWidth, type DocumentFontMetrics } from './DocumentFontMetrics';
import { documentCodeText, documentCodeWidth } from './DocumentMarkdownLayout';

export type AuthorTable = Extract<DocumentBlock, { type: 'table' }>;
export interface DocumentTablePlan { widths: number[]; halfPoints: number }
export const TABLE_CELL_PAD = 80;
export const DEFAULT_TABLE_HALF_POINTS = 21;
export const tableBodyWidth = (page: 'a4' | 'letter') => page === 'a4' ? 9026 : 9360;
const sizes = [DEFAULT_TABLE_HALF_POINTS, 20, 19, 18, 17, 16] as const;
const floor = sizes.length - 1;
const padding = TABLE_CELL_PAD * 2;

const currency = String.raw`(?:[A-Z]{0,3}[$＄]|(?:CN|JP)?[¥￥]|[€£￡₩￦])`;
const digits = String.raw`(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.[0-9]+)?`;
const number = String.raw`[+−-]?(?:${currency} ?)?${digits}`;
const unit = String.raw`(?:\p{Script=Han}{1,4}|(?:(?=\p{Script=Latin})\p{L}\p{M}*){1,4}|[%％‰]|°[CFＣＦ])`;
const tableNumber = new RegExp(String.raw`^(${number}|\(${number}\))(?: *(${unit}))?$`, 'u');
const currencySign = /[$＄¥￥€£￡₩￦]/;
const signedAmount = String.raw`[+−-]?${currency} ?${digits}`;
const currencyAmount = new RegExp(String.raw`\(${signedAmount}\)|${signedAmount}`, 'g');

function classifyTableNumber(clusters: readonly DocumentCluster[]) {
  const text = clusters.map(cluster => cluster.text).join('').trim();
  const match = tableNumber.exec(text);
  if (!match) return;
  const start = clusters.findIndex(cluster => cluster.text.trim() !== '');
  const numberEnd = start + match[1].length; // The number uses one cluster per code unit.
  let end = clusters.length;
  while (clusters[end - 1].text.trim() === '') end--;
  return { numberEnd, quantity: match[2] || currencySign.test(match[1]) ? { start, numberEnd, end } : undefined };
}

export function documentTableQuantity(clusters: readonly DocumentCluster[]) {
  return classifyTableNumber(clusters)?.quantity;
}

/** Suppressed breaks inside prose amounts, indexed by the cluster on the right. */
export function currencyAmountInterior(clusters: readonly DocumentCluster[]) {
  const text = clusters.map(cluster => cluster.text).join('');
  const interior = new Set<number>();
  let index = 0;
  let offset = 0;
  let previousEnd = -1;
  for (const match of text.matchAll(currencyAmount)) {
    // A hyphen immediately following another amount separates the range.
    const start = match.index + (match.index === previousEnd && match[0].startsWith('-') ? 1 : 0);
    const end = match.index + match[0].length;
    previousEnd = end;
    while (offset < end) {
      if (offset > start) interior.add(index);
      offset += clusters[index++].text.length;
    }
  }
  return interior;
}

interface ColumnWidths {
  clusters: readonly number[];
  spans: readonly number[];
  floorSpans: ReadonlySet<number>;
  floorNumbers?: ReadonlySet<number>;
  floorCellWidth: number;
}

export function equalTablePlan(bodyWidth: number, columns: number): DocumentTablePlan {
  const equal = Math.floor(bodyWidth / columns);
  return { widths: Array.from({ length: columns }, (_, i) => equal + (i === columns - 1 ? bodyWidth % columns : 0)),
    halfPoints: DEFAULT_TABLE_HALF_POINTS };
}

/** Column measurements exclude padding. Candidate widths and fallback widths share the same page budget. */
export function planDocumentTable(bodyWidth: number, columns: readonly ColumnWidths[]): DocumentTablePlan {
  const equal = equalTablePlan(bodyWidth, columns.length).widths;
  for (const [i, halfPoints] of sizes.entries()) {
    const widths = columns.map(column => Math.max(column.clusters[i], column.spans[i]) + padding);
    if (widths.every((width, c) => width <= equal[c])) return { widths: equal, halfPoints };
    widths[0] = Math.max(widths[0], Math.min(1440, equal[0]));
    const spare = bodyWidth - widths.reduce((sum, width) => sum + width, 0);
    if (spare >= 0) {
      widths[0] += spare;
      return { widths, halfPoints };
    }
  }

  const widths = columns.map(column => column.clusters[floor] + padding);
  let spare = bodyWidth - widths.reduce((sum, width) => sum + width, 0);
  if (spare < 0) throw new DocumentFailure('layout-unrepresentable');
  const numberSpans = columns.map(column => [...(column.floorNumbers ?? [])].sort((a, b) => a - b));
  const numberDeficit = widths.reduce((sum, width, c) =>
    sum + Math.max(0, (numberSpans[c].at(-1) ?? 0) + padding - width), 0);
  if (numberDeficit > spare) {
    const deficits = columns.map((column, c) => Math.max(0, Math.min(equal[c], column.floorCellWidth + padding) - widths[c]));
    const totalDeficit = deficits.reduce((sum, deficit) => sum + deficit, 0);
    // When cluster minima make all targets unaffordable, divide the spare width proportionally.
    // Round cumulative shares so the integer additions still use exactly the available budget.
    let cumulativeDeficit = 0;
    let allocated = 0;
    for (const [c, deficit] of deficits.entries()) {
      cumulativeDeficit += deficit;
      const share = totalDeficit <= spare ? cumulativeDeficit : Math.floor(spare * cumulativeDeficit / totalDeficit);
      widths[c] += share - allocated;
      allocated = share;
    }
    spare -= allocated;
  }
  const allocate = (spans: number[][]) => {
    const cursor = columns.map(() => 0);
    while (spare > 0) {
      let next = -1;
      let deficit = spare + 1;
      for (const [c, values] of spans.entries()) {
        while (cursor[c] < values.length && values[cursor[c]] + padding <= widths[c]) cursor[c]++;
        if (cursor[c] === values.length) continue;
        const needed = values[cursor[c]] + padding - widths[c];
        if (needed < deficit) { next = c; deficit = needed; }
      }
      if (next < 0) break;
      widths[next] += deficit;
      spare -= deficit;
    }
  };
  allocate(numberSpans);
  allocate(columns.map(column => [...column.floorSpans].sort((a, b) => a - b)));
  widths[0] += spare;
  return { widths, halfPoints: sizes[floor] };
}

export async function measureDocumentTable(table: AuthorTable, bodyWidth: number, font: DocumentFontMetrics) {
  const zeros = () => sizes.map(() => 0);
  const columns = table.headers.map(() => ({
    clusters: zeros(), spans: zeros(), floorSpans: new Set<number>(), floorNumbers: new Set<number>(), floorCellWidth: 0,
  }));
  const measureCell = async (cell: DocumentText, c: number, header: boolean) => {
    const { clusters, issues } = admitDocumentText(cell);
    if (issues.length) throw new DocumentFailure(issues[0].code);
    const numericCell = classifyTableNumber(clusters);
    const quantity = numericCell?.quantity;
    const currencyInterior = quantity ? undefined : currencyAmountInterior(clusters);
    const column = columns[c];
    const span = zeros();
    let lineWidth = 0;
    const addSpan = () => {
      // An individually impossible span will wrap at any size. Keep its cluster minima but ignore its span width.
      if (span[floor] <= bodyWidth - padding) {
        column.floorSpans.add(span[floor]);
        for (const [i, width] of span.entries()) column.spans[i] = Math.max(column.spans[i], width);
      }
      span.fill(0);
    };
    const atoms = clusters.map(cluster => ({ text: cluster.code ? documentCodeText(cluster.text) : cluster.text,
      language: cluster.language, bold: cluster.bold, code: cluster.code, cjkBreak: isCjkLineBreakCluster(cluster) }));
    let selected: Awaited<ReturnType<DocumentFontMetrics>> | undefined;
    let previousLanguage: string | undefined;
    let previousBold: boolean | undefined;
    for (const [j, atom] of atoms.entries()) {
      const bold = header || atom.bold;
      if (!selected || previousLanguage !== atom.language || previousBold !== bold) {
        selected = await font(atom.language, bold);
        previousLanguage = atom.language;
        previousBold = bold;
      }
      const { text } = atom;
      const advance = selected.advance(text);
      const countInSpan = quantity ? j >= quantity.start && j < quantity.end : !/^\s$/.test(text) || currencyInterior?.has(j + 1);
      for (const [i, halfPoints] of sizes.entries()) {
        const width = Math.max(clusterWidth(advance, selected.units, halfPoints), atom.code ? documentCodeWidth(text, halfPoints) : 0);
        column.clusters[i] = Math.max(column.clusters[i], width);
        if (countInSpan) span[i] += width;
        if (i === floor) lineWidth += width;
      }
      if (text === '\n' || j === atoms.length - 1) {
        column.floorCellWidth = Math.max(column.floorCellWidth, lineWidth);
        lineWidth = 0;
      }
      if (j + 1 === numericCell?.numberEnd) column.floorNumbers.add(span[floor]);
      if (!quantity && !currencyInterior?.has(j + 1)
        && isDocumentLineBreak(atom, atoms[j + 1])) addSpan();
    }
    if (quantity) {
      // Require the whole quantity at every candidate size, even when it needs the floor fallback.
      for (const [i, width] of span.entries()) column.spans[i] = Math.max(column.spans[i], width);
      column.floorSpans.add(span[floor]);
    } else addSpan();
  };
  for (const [c, cell] of table.headers.entries()) await measureCell(cell, c, true);
  for (const row of table.rows) for (const [c, cell] of row.entries()) await measureCell(cell, c, false);
  return planDocumentTable(bodyWidth, columns);
}
