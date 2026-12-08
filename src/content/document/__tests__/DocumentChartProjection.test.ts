import { expect, it } from 'vitest';
import { projectDocumentChart, chartDataTable } from '../DocumentChartProjection';
import type { DocumentChart, DocumentText } from '../DocumentContracts';

const text = (text: string): DocumentText => [{ text, bold: false, language: 'en' }];
const chart = (kind: DocumentChart['kind'] = 'bar', values = [-2.5, 0, 3.25, 3.25]): DocumentChart => ({
  type: 'chart', kind, title: text('Title'), categories: ['Q1', '\u65e5\u672c\u8a9e', '\u5b63\u5ea6', 'Q1'].slice(0, values.length).map(text),
  series: [{ label: text('B'), values }, { label: text('A'), values: values.map(() => 1) }],
  x_label: text('X'), y_label: text('Y'), source_note: text('note'),
});
const projection = (kind: DocumentChart['kind'], values: number[]) => {
  const input = chart(kind, values); input.series.pop();
  return projectDocumentChart(input, 2, 1);
};

it('retains order, legend, duplicate categories, raw numeric tokens, grouped signed bars and immutable copies', () => {
  const raw = chart(); const p = projectDocumentChart(raw, 3, 2);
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
  expect(projectDocumentChart(raw, 0, 1).dataTableRequested).toBe(false);
});
