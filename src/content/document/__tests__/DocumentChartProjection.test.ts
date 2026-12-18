import { expect, it } from 'vitest';
import { projectDocumentChart, chartDataTable, chartVerificationTable } from '../DocumentChartProjection';
import { DOCUMENT_CHART_SOURCE_FACTS, documentPlainText, type DocumentChart, type DocumentText } from '../DocumentContracts';
import { canonicalDocumentLanguage } from '../DocumentLanguage';

const text = (text: string): DocumentText => [{ text, bold: false, language: 'en' }];
const chart = (kind: DocumentChart['kind'] = 'bar', values = [-2.5, 0, 3.25, 3.25]): DocumentChart => ({
  type: 'chart', kind, title: text('Title'), categories: ['Q1', '\u65e5\u672c\u8a9e', '\u5b63\u5ea6', 'Q1'].slice(0, values.length).map(text),
  series: [{ label: text('B'), values }, { label: text('A'), values: values.map(() => 1) }],
  x_label: text('X'), y_label: text('Y'), source_note: text('note'),
});
const projection = (kind: DocumentChart['kind'], values: number[]) => {
  const input = chart(kind, values); input.series.pop();
  return projectDocumentChart(input, 2, 1, 'en');
};

it('retains order, legend, duplicate categories, raw numeric tokens, grouped signed bars and immutable copies', () => {
  const raw = chart(); const p = projectDocumentChart(raw, 3, 2, 'en');
  expect(p.categories.map(c => c.plain)).toEqual(['Q1', '\u65e5\u672c\u8a9e', '\u5b63\u5ea6', 'Q1']);
  expect(p.categories.map(c => c.x)).toEqual([.125, .375, .625, .875]);
  expect(p.legend).toEqual([0, 1]); expect(p.series.map(s => s.plain)).toEqual(['B', 'A']);
  expect(p.series[0].tokens).toEqual(['-2.5', '0', '3.25', '3.25']);
  expect(p.axis).toMatchObject({ min: -4, max: 4, majorUnit: 2 });
  expect(p.axis.ticks.map(t => t.text)).toEqual(['-4', '-2', '0', '2', '4']);
  expect(p.zero).toBe(.5);
  expect(p.series[0].points[0]).toMatchObject({ bottom: .1875, top: .5, zeroMarker: false });
  expect(p.series[0].points[1]).toMatchObject({ bottom: .5, top: .5, zeroMarker: true });
  expect(p.series[0].points[2]).toMatchObject({ bottom: .5, top: .90625 });
  expect(p.series[0].points[0].x).toBeCloseTo(.125 - .25 / 2.75);
  expect(p.series[1].points[0].x).toBeCloseTo(.125);
  expect(p.captions.map(r => r.map(t => t.text).join(''))).toEqual(['Source note (supplied): note', 'Data: supplied']);
  expect(p.pagination).toEqual({ keepChartAndCaptionsTogether: true, tableMayFlow: true, repeatTableHeaders: true });
  raw.series[0].values[0] = 99; raw.categories[0][0].text = 'changed';
  expect(p.series[0].values[0]).toBe(-2.5); expect(p.categories[0].plain).toBe('Q1');
  expect(Object.isFrozen(p.series[0].values)).toBe(true);
});

it('includes a bar zero baseline for all signs and expands zero and constant line ranges', () => {
  expect(projection('bar', [2, 4]).dataExtent).toEqual({ lo: 0, hi: 4 });
  expect(projection('bar', [-2, -4]).dataExtent).toEqual({ lo: -4, hi: 0 });
  expect(projection('bar', [0, 0]).dataExtent).toEqual({ lo: 0, hi: 1 });
  expect(projection('line', [0]).dataExtent).toEqual({ lo: -1, hi: 1 });
  expect(projection('line', [-10, -10]).dataExtent).toEqual({ lo: -11, hi: -9 });
  expect(projection('line', [10]).dataExtent).toEqual({ lo: 9, hi: 11 });
  expect(projection('line', [3, 4]).axis.min).toBeGreaterThan(0);
  expect(projection('line', [3]).series[0].points).toEqual([{ x: .5, y: .5 }]);
});

it('keeps finite ordered ticks and overflow-safe plot coordinates for fractional and extreme values', () => {
  const fractional = projection('line', [.1, .2, .3]);
  expect(fractional.axis.ticks.map(t => t.text)).toEqual(['0.1', '0.15', '0.2', '0.25', '0.3']);
  expect(fractional.series[0].tokens).toEqual(['0.1', '0.2', '0.3']);
  for (const values of [[-1e308, 1e308], [Number.MIN_VALUE], [Number.MAX_VALUE], [-Number.MAX_VALUE, Number.MAX_VALUE]]) {
    const p = projection('line', values);
    expect(p.axis.min).toBeLessThanOrEqual(Math.min(...values)); expect(p.axis.max).toBeGreaterThanOrEqual(Math.max(...values));
    expect(p.axis.majorUnit).toBeGreaterThan(0); expect(Number.isFinite(p.axis.majorUnit)).toBe(true);
    const ticks = p.axis.ticks.map(t => t.value);
    expect(ticks.every((v, k) => Number.isFinite(v) && (k === 0 || v > ticks[k - 1]))).toBe(true);
    for (const point of p.series[0].points) expect(point).toMatchObject({ y: expect.any(Number) });
  }
});

it('requests no table by default and uses wide only when measured columns fit', () => {
  const raw = chart(); expect(chartDataTable(raw, 100, [30, 30, 30])).toBe('none');
  expect(chartDataTable({ ...raw, data_table: false }, 100, [30, 30, 30])).toBe('none');
  expect(chartDataTable({ ...raw, data_table: true }, 100, [30, 30, 30])).toBe('wide');
  expect(chartDataTable({ ...raw, data_table: true }, 80, [30, 30, 30])).toBe('long');
  expect(projectDocumentChart(raw, 0, 1, 'en').dataTableRequested).toBe(false);
});

it.each([
  ['zh', 'zh-Hans'], ['zh-CN', 'zh-Hans'], ['ZH-sg', 'zh-Hans'], ['zh-Hans-MY', 'zh-Hans'],
  ['en-GB', 'en'], ['und', 'en'], ['fr', 'en'], ['zh-Hant', 'en'], ['zh-TW', 'en'],
])('uses the declared language %s with catalog %s and preserves authored runs', (language, effective) => {
  const raw = chart();
  raw.title = [{ text: 'Titre', language: 'fr', bold: true }, { text: '季度', language: 'zh-Hans', bold: false }];
  raw.source_note = [{ text: 'Source A ', language: 'en', bold: true }, { text: '原文', language: 'zh-Hant', bold: false }];
  const p = projectDocumentChart(raw, 0, 1, canonicalDocumentLanguage(language));
  expect(p.language).toBe(effective);
  expect(p.title).toEqual(raw.title);
  expect(p.captions[0].slice(1)).toEqual(raw.source_note);
  expect(p.captions[0][0].text).toBe(effective === 'en' ? 'Source note (supplied): ' : '来源说明（由作者提供）：');
  expect(p.captions[1][0].text).toBe(effective === 'en' ? 'Data: supplied' : '数据：由作者提供');
  expect(p.generatedTexts.every(({ text: runs }) => runs.every(run => run.language === effective))).toBe(true);
});

it('joins supplied and verified captions with the catalog spacing', () => {
  const raw = chart();
  const transformation = 'transformation-12345678-1234-4234-8234-123456789abc';
  const snapshot = 'workbook-12345678-1234-4234-8234-123456789abc';
  const digest = 'a'.repeat(64);
  raw[DOCUMENT_CHART_SOURCE_FACTS] = [{
    binding: 1, block_index: 0, chart: 1, target: { kind: 'chart', series_index: 0, role: 'values' },
    transformation_ref: transformation, selection: { transformation_ref: transformation, fields: ['value'] },
    sources: [{ snapshot_ref: snapshot, sha256: digest }], rows: 4, cells: 4,
    unresolved_cells: 0, structural_cells: 0, normalized_cells: 0, partial: false,
    supplied: { cells: 4, differences: 1 },
  }];

  const zh = projectDocumentChart(raw, 0, 1, 'zh-Hans').captions.map(documentPlainText);
  expect(zh[0]).toBe('来源说明（由作者提供）：note');
  expect(zh[1]).toBe('类别：由作者提供');
  expect(zh[2]).toBe(`系列 1 的数值：已核验来源：${transformation}; ${snapshot} SHA-256 ${digest}; value 第 1–4 行; 已更正 1 处作者提供的数据差异`);
  expect(zh[3]).toBe('系列 2 的数值：由作者提供');

  const en = projectDocumentChart(raw, 0, 1, 'en').captions.map(documentPlainText);
  expect(en[2]).toBe(`Series 1 values: Verified source: ${transformation}; ${snapshot} SHA-256 ${digest}; value rows 1–4; 1 supplied differences corrected`);
});

it('keeps the exact signed, fractional and exponent tokens in both verification table forms', () => {
  const values = [-11464349.5, 2.4497017, 1e-8, 1e21];
  const raw = { ...chart('bar', values), data_table: true };
  const p = projectDocumentChart(raw, 0, 1, 'zh-Hans');
  expect(p.series[0].tokens).toEqual(values.map(String));
  const wide = chartVerificationTable(p, raw, 'wide').rows.map(row => row[1][0].text);
  const long = chartVerificationTable(p, raw, 'long').rows.filter((_, index) => index % 2 === 0).map(row => row[4][0].text);
  expect(wide).toEqual(['-11,464,349.5', '2.4497017', '1e-8', '1e+21']);
  expect(long).toEqual(wide);
  expect(wide.map(token => token.replaceAll(',', ''))).toEqual(values.map(String));
});

it('groups only eligible integer ticks and preserves the scale, positions and exact chart values', () => {
  const p = projection('bar', [-25000000, 10000000]);
  expect(p.axis).toMatchObject({ min: -30000000, max: 10000000, majorUnit: 10000000, format: '[$-409]#,##0' });
  expect(p.axis.ticks.map(tick => [tick.text, tick.position])).toEqual([
    ['-30,000,000', 0], ['-20,000,000', .25], ['-10,000,000', .5], ['0', .75], ['10,000,000', 1],
  ]);
  expect(p.series[0].points[0]).toMatchObject({ bottom: .125, top: .75 });
  expect(p.series[0].values).toEqual([-25000000, 10000000]);
  const fractional = projection('line', [1000.1, 1000.3]);
  expect(fractional.axis.format).toBe('General');
  expect(fractional.axis.ticks.map(tick => tick.text)).toContain('1000.15');
  const large = projection('bar', [1e15]);
  expect(large.axis.format).toBe('General');
  expect(large.axis.ticks.at(-1)?.text).toBe('1000000000000000');
});
