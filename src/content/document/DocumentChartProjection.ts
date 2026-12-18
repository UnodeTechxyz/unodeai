import { DOCUMENT_CHART_SOURCE_FACTS, DOCX_MAX_TABLE_COLUMNS, validateChartPointBound, DocumentFailure, documentPlainText, type DocumentChart, type DocumentText } from './DocumentContracts';
import { documentChartText, groupChartValue, GROUPED_CHART_AXIS_FORMAT } from './DocumentChartText';

// Decimal integer arithmetic at the smallest exponent used by a finite Number's shortest token.
// It avoids both overflowing spans and underflowing the candidate interval.
const unit = 324;
function decimal(value: number): bigint {
  const [mantissa, exponent = '0'] = String(value).split('e');
  const fraction = mantissa.split('.')[1]?.length ?? 0;
  return BigInt(mantissa.replace('.', '')) * 10n ** BigInt(unit + Number(exponent) - fraction);
}
const numeric = (value: bigint) => Number(`${value}e-${unit}`);
const floor = (value: bigint, step: bigint) => value / step - (value % step < 0n ? 1n : 0n);
const ceil = (value: bigint, step: bigint) => -floor(-value, step);

function adjacent(value: number, up: boolean): number {
  if (value === 0) return up ? Number.MIN_VALUE : -Number.MIN_VALUE;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  view.setBigUint64(0, view.getBigUint64(0) + ((value > 0) === up ? 1n : -1n));
  return view.getFloat64(0);
}

function extent(chart: DocumentChart) {
  let lo = Infinity; let hi = -Infinity;
  for (const series of chart.series) for (const value of series.values) {
    lo = Math.min(lo, value); hi = Math.max(hi, value);
  }
  if (chart.kind === 'bar') {
    lo = Math.min(0, lo); hi = Math.max(0, hi);
    if (lo === hi) hi = 1;
  } else if (lo === hi) {
    const c = lo;
    if (c === 0) return { lo: -1, hi: 1 };
    const delta = Math.abs(c) / 10;
    lo = c - delta; hi = c + delta;
    if (lo === c) lo = adjacent(c, false);
    if (hi === c) hi = adjacent(c, true);
    if (!Number.isFinite(lo)) lo = c;
    if (!Number.isFinite(hi)) hi = c;
  }
  return { lo, hi };
}

function axis(lo: number, hi: number, blockIndex: number) {
  const low = decimal(lo); const high = decimal(hi); const span = high - low;
  let power = 1n;
  while (power * 50n < span) power *= 10n;
  const step = [1n, 2n, 5n, 10n].map(n => n * power).find(n => n * 5n >= span)!;
  const start = floor(low, step); const end = ceil(high, step);
  const make = (first: bigint, interval: bigint, count: number) => {
    const majorUnit = numeric(interval);
    const ticks = Array.from({ length: count + 1 }, (_, i) => numeric(first + BigInt(i) * interval));
    if (!Number.isFinite(majorUnit) || majorUnit <= 0 || decimal(majorUnit) !== interval
      || ticks.some((v, i) => !Number.isFinite(v) || (i > 0 && v <= ticks[i - 1]))
      || ticks[0] > lo || ticks.at(-1)! < hi) return undefined;
    return { min: ticks[0], max: ticks.at(-1)!, majorUnit, ticks: ticks.map(value => ({ value, text: String(value) })) };
  };
  const outward = make(start * step, step, Number(end - start));
  if (outward) return outward;
  // Extreme limits: use finite data endpoints only when the equal interval itself is representable.
  for (let divisions = 5; divisions >= 1; divisions--) {
    const n = BigInt(divisions);
    if (span % n !== 0n) continue;
    const interval = span / n;
    if (!Number.isFinite(numeric(interval)) || decimal(numeric(interval)) !== interval) continue;
    if (Array.from({ length: divisions + 1 }, (_, i) => low + BigInt(i) * interval)
      .some(v => !Number.isFinite(numeric(v)) || decimal(numeric(v)) !== v)) continue;
    const fallback = make(low, interval, divisions);
    if (fallback) return fallback;
  }
  throw new DocumentFailure('layout-unrepresentable', blockIndex);
}

const palette = ['#2563eb', '#c2410c', '#15803d', '#9333ea', '#be123c', '#0e7490'];
const styles = ['solid', 'dash', 'dot', 'dash-dot'];
const markers = ['circle', 'square', 'diamond', 'triangle'];
const cloneText = (text: DocumentText) => Object.freeze(text.map(run => Object.freeze({ ...run })));
const generated = (text: string, language: string): DocumentText => [{ text, bold: false, language }];

export function chartVerificationTable(p: ReturnType<typeof projectDocumentChart>, chart: DocumentChart, form: 'wide' | 'long') {
  const text = (value: string) => generated(value, p.language);
  const value = (series: number, row: number) => text(groupChartValue(p.series[series].tokens[row]));
  if (form === 'wide') return {
    headers: [...p.wideHeaders.map(text), ...chart.series.map(s => s.label)],
    rows: chart.categories.map((cat, row) => [cat, ...p.series.map(s => value(s.index, row))]),
  };
  return {
    headers: p.longHeaders.map(text),
    rows: chart.categories.flatMap((cat, row) => chart.series.map((series, index) =>
      [text(String(row + 1)), cat, text(String(index + 1)), series.label, value(index, row)])),
  };
}

/** The measured widths are supplied by the renderer; no heuristic character count substitutes for measurement. */
export function chartDataTable(chart: DocumentChart, availableWidth: number, measuredColumnWidths: readonly number[]) {
  if (chart.data_table !== true) return 'none' as const;
  return chart.series.length + 1 <= DOCX_MAX_TABLE_COLUMNS && measuredColumnWidths.length === chart.series.length + 1
    && measuredColumnWidths.every(width => Number.isFinite(width) && width > 0)
    && measuredColumnWidths.reduce((sum, width) => sum + width, 0) <= availableWidth ? 'wide' as const : 'long' as const;
}

/** Shared label-only thinning; widths are measured in twips by the renderer (PDF can convert points × 20). */
export function projectCategoryLabels(p: ReturnType<typeof projectDocumentChart>, plotWidth: number, measuredWidths: readonly number[]) {
  const slot = plotWidth / p.categories.length;
  // A grouped bar must have at least 1pt (20 twips) of horizontal ink, including the 75% gap in its group budget.
  // Lines have no minimum horizontal point separation: the existing 10,000-point bound still applies.
  if (p.kind === 'bar' && slot / (p.series.length + p.gapWidth / 100) < 20)
    throw new DocumentFailure('layout-unrepresentable', p.blockIndex);
  const widest = measuredWidths.reduce((max, width) => Math.max(max, width), 0);
  const categoryLabelInterval = Math.min(p.categories.length, Math.max(1, Math.ceil(widest / slot)));
  const labelIndices = p.categories.filter(c => c.index % categoryLabelInterval === 0).map(c => c.index);
  // Multiple visible labels must fit their reserved spacing; a lone label may wrap over the full plot.
  if (labelIndices.length > 1 && labelIndices.some(i => Math.ceil(measuredWidths[i] / slot) > categoryLabelInterval))
    throw new DocumentFailure('layout-unrepresentable', p.blockIndex);
  return Object.freeze({ categoryLabelInterval, labelIndices: Object.freeze(labelIndices),
    labelWidth: Math.min(plotWidth, slot * categoryLabelInterval) });
}

/** One atomic chart group, separately flowing optional table. All geometry is normalized to the plot rectangle. */
export function projectDocumentChart(chart: DocumentChart, blockIndex: number, ordinal: number, language: string) {
  validateChartPointBound(chart.categories.length, chart.series.length, `document.blocks[${blockIndex}].series`, blockIndex);
  if (chart.categories.length + 1 > 1_048_576 || chart.series.length + 1 > 16_384)
    throw new DocumentFailure('layout-unrepresentable', blockIndex);
  const dataExtent = extent(chart);
  const y = axis(dataExtent.lo, dataExtent.hi, blockIndex);
  const groupedTicks = y.ticks.every(tick => /^-?\d{1,15}$/.test(tick.text))
    && y.ticks.some(tick => Math.abs(tick.value) >= 1000);
  const catalog = documentChartText(language);
  const generatedText = (value: string) => cloneText(generated(value, catalog.language));
  const low = decimal(y.min); const span = decimal(y.max) - low;
  // Scale the bigint ratio before conversion; intermediate span can exceed Number.MAX_VALUE.
  const normalize = (value: number) => Number((decimal(value) - low) * 10n ** 18n / span) / 1e18;
  const slot = 1 / chart.categories.length;
  const barWidth = slot / (chart.series.length + 0.75);
  const categories = chart.categories.map((text, index) => Object.freeze({ index, text: cloneText(text), plain: documentPlainText(text), x: (index + 0.5) * slot }));
  const series = chart.series.map(({ label, values }, index) => {
    const points = values.map((value, k) => {
      const x = categories[k].x; const position = normalize(value);
      if (chart.kind === 'line') return Object.freeze({ x, y: position });
      const zero = normalize(0);
      return Object.freeze({ x: x + (index - chart.series.length / 2) * barWidth, width: barWidth,
        bottom: Math.min(zero, position), top: Math.max(zero, position), zeroMarker: value === 0 });
    });
    return Object.freeze({ index, label: cloneText(label), plain: documentPlainText(label), values: Object.freeze([...values]),
      tokens: Object.freeze(values.map(String)), color: palette[index % palette.length],
      lineStyle: styles[Math.floor(index / palette.length) % styles.length],
      marker: markers[Math.floor(index / palette.length) % markers.length], points: Object.freeze(points) });
  });
  const facts = chart[DOCUMENT_CHART_SOURCE_FACTS] ?? [];
  const { captionSeparator } = catalog;
  const scope = (role: 'values' | 'categories', index: number) => {
    const fact = facts.find(f => f.target.role === role && f.target.series_index === index);
    const label = role === 'categories' ? catalog.categories : catalog.seriesValues(index + 1);
    if (!fact) return generatedText(label + captionSeparator + catalog.supplied);
    const rows = fact.selection.rows ?? { first: 1, last: fact.rows };
    return generatedText(label + captionSeparator + catalog.verifiedSource + captionSeparator + fact.transformation_ref + '; '
      + fact.sources.map(source => source.snapshot_ref + ' SHA-256 ' + source.sha256).join('; ')
      + '; ' + catalog.rows(fact.selection.fields[0], rows.first, rows.last)
      + '; ' + catalog.corrected(fact.supplied.differences));
  };
  const provenance = facts.length ? [scope('categories', 0), ...chart.series.map((_, i) => scope('values', i))]
    : [generatedText(catalog.dataSupplied)];
  const notePrefix = generatedText(catalog.sourceNote + captionSeparator);
  const captions = [...provenance];
  if (chart.source_note) captions.unshift(Object.freeze([...notePrefix, ...cloneText(chart.source_note)]));
  const ticks = y.ticks.map(tick => {
    const text = groupedTicks ? groupChartValue(tick.text) : tick.text;
    return Object.freeze({ ...tick, text, runs: generatedText(text), position: normalize(tick.value) });
  });
  const wideHeaders = Object.freeze([catalog.category]);
  const longHeaders = Object.freeze([catalog.categoryNumber, catalog.category, catalog.seriesNumber, catalog.series, catalog.value]);
  const dataTableRequested = chart.data_table === true;
  const generatedTexts = [...ticks.map((tick, index) => ({ field: `ticks[${index}]`, text: tick.runs })),
    ...(chart.source_note ? [{ field: 'source_caption', text: notePrefix }] : []), ...provenance.map(text => ({ field: 'provenance_caption', text })),
    ...(dataTableRequested ? [
      ...wideHeaders.map((header, index) => ({ field: `wide_table_headers[${index}]`, text: generatedText(header) })),
      ...longHeaders.map((header, index) => ({ field: `long_table_headers[${index}]`, text: generatedText(header) })),
    ] : [])];
  return Object.freeze({ blockIndex, ordinal, kind: chart.kind, title: cloneText(chart.title), categories: Object.freeze(categories),
    series: Object.freeze(series), legend: Object.freeze(series.map(s => s.index)),
    xLabel: chart.x_label && cloneText(chart.x_label), yLabel: chart.y_label && cloneText(chart.y_label),
    sourceNote: chart.source_note && cloneText(chart.source_note), captions: Object.freeze(captions),
    generatedTexts: Object.freeze(generatedTexts.map(field => Object.freeze(field))),
    dataExtent: Object.freeze(dataExtent), axis: Object.freeze({ min: y.min, max: y.max, majorUnit: y.majorUnit,
      format: groupedTicks ? GROUPED_CHART_AXIS_FORMAT : 'General', ticks: Object.freeze(ticks) }),
    zero: chart.kind === 'bar' ? normalize(0) : undefined, slot, gapWidth: 75, overlap: 0,
    pagination: Object.freeze({ keepChartAndCaptionsTogether: true, tableMayFlow: true, repeatTableHeaders: true }),
    language: catalog.language, wideHeaders, longHeaders, dataTableRequested });
}
