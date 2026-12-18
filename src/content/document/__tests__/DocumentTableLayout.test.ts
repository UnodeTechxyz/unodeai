import { expect, it } from 'vitest';
import { documentFontMetrics } from '../DocumentFontMetrics';
import { admitDocumentText } from '../DocumentLayoutAdmission';
import { documentTableQuantity, measureDocumentTable, planDocumentTable, type AuthorTable } from '../DocumentTableLayout';
import { englishGrid, englishTable, financialGrid, fittedRequest, quantityFitFonts, tableFitFont, tableFitFonts } from './tableFitFixture';

const measure = (table: unknown, bodyWidth = 9026) =>
  measureDocumentTable(fittedRequest('pdf', table, 'en').document.blocks[0] as AuthorTable, bodyWidth, documentFontMetrics(tableFitFonts));

it('keeps the equal three-column grid at 10.5 pt and puts rounding on the last column', async () => {
  const table = { type: 'table', headers: ['A', 'B', 'C'], rows: [['a', '$1,273,817', '-12.75%']] };
  expect(await measure(table)).toEqual({ widths: [3008, 3008, 3010], halfPoints: 21 });
  expect(await measure(table, 9360)).toEqual({ widths: [3120, 3120, 3120], halfPoints: 21 });
});

it('widens the whole mixed-run span before shrinking and preserves the first-column reservation', async () => {
  expect(await measure(englishTable)).toEqual({ widths: englishGrid, halfPoints: 21 });
});

it('chooses the first fitting size', async () => {
  const { document } = fittedRequest('pdf');
  expect(await measureDocumentTable(document.blocks[0] as AuthorTable, 9026, documentFontMetrics(tableFitFonts)))
    .toEqual({ widths: financialGrid, halfPoints: 19 });
});

it('leaves a table at 10.5 pt when an individually unfittable span is the only outlier', async () => {
  const table = { type: 'table', headers: ['A', 'B', 'C'], rows: [['A', 'X'.repeat(200), 'C'], ['B', '$123,456,789', 'D']] };
  expect(await measure(table)).toEqual({ widths: [3008, 3008, 3010], halfPoints: 21 });
});

it('fits the smallest deficits at the floor, breaks ties by column, and keeps shorter spans behind outliers', () => {
  const column = (max: number, ...floorSpans: number[]) =>
    ({ clusters: Array(6).fill(80), spans: Array(6).fill(max), floorSpans: new Set(floorSpans), floorCellWidth: max });
  expect(planDocumentTable(9026, [
    column(5000, 1600, 5000), column(6000, 1600, 3400, 6000), column(6000, 1600, 3400, 6000),
  ])).toEqual({ widths: [1906, 3560, 3560], halfPoints: 16 });
  expect(planDocumentTable(5000, [
    column(4500, 1600, 4500), column(4500, 1600, 4500), column(4500, 1600, 4500),
  ])).toEqual({ widths: [3000, 1760, 240], halfPoints: 16 });
});
it('reserves the width of the real bold header when its normal weight would fit the equal grid', async () => {
  const table = { type: 'table', headers: ['A', 'W'.repeat(25), 'C'], rows: [['a', 'b', 'c']] };
  expect(await measure(table)).toEqual({ widths: [5066, 3660, 300], halfPoints: 21 });
});

it('reserves bare numbers at the floor before widening any column for a unit', async () => {
  const amount = '12,738,166';
  const table = { type: 'table', headers: ['Label', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'],
    rows: [['a', ...Array(5).fill(amount + ' 元'), ...Array(4).fill(amount)]] };
  await expect(measureDocumentTable(fittedRequest('pdf', table).document.blocks[0] as AuthorTable, 9026, documentFontMetrics(quantityFitFonts)))
    .resolves.toEqual({ widths: [386, ...Array(9).fill(960)], halfPoints: 16 });
});

const floorColumn = (cluster: number, span: number, floorCellWidth: number, floorNumber?: number) => ({
  clusters: Array(6).fill(cluster), spans: Array(6).fill(span), floorCellWidth,
  floorSpans: new Set([span]), floorNumbers: floorNumber === undefined ? undefined : new Set([floorNumber]),
});

const wideNumberColumns = (count: number) => Array.from({ length: count }, (_, i) => {
  const withUnit = i < 5;
  const cellWidth = withUnit ? 992 : 832;
  return floorColumn(withUnit ? 160 : 86, cellWidth, cellWidth, 832);
});

it.each([
  [10, 'short', 160], [10, 'long', 1280], [12, 'short', 160], [12, 'long', 1280],
])('protects all %i columns at the floor with a %s label', (count, _label, labelWidth) => {
  const bodyWidth = 9026;
  const columns = [floorColumn(160, 160, labelWidth), ...wideNumberColumns(count - 1)];
  const plan = planDocumentTable(bodyWidth, columns);
  expect(plan.halfPoints).toBe(16);
  expect(plan.widths.reduce((sum, width) => sum + width, 0)).toBe(bodyWidth);
  const equalWidth = Math.floor(bodyWidth / count);
  for (const [c, column] of columns.entries()) {
    const equalShare = equalWidth + (c === count - 1 ? bodyWidth % count : 0);
    expect(plan.widths[c]).toBeGreaterThanOrEqual(Math.min(equalShare, column.floorCellWidth + 160));
  }
});

it('keeps the existing numeric allocation at an exact fit and protects the grid one twip below it', () => {
  const columns = [floorColumn(160, 160, 160), ...wideNumberColumns(9)];
  expect(planDocumentTable(9248, columns)).toEqual({ widths: [320, ...Array(9).fill(992)], halfPoints: 16 });
  expect(planDocumentTable(9247, columns)).toEqual({ widths: [387, ...Array(7).fill(992), 924, 992], halfPoints: 16 });
});

it('keeps the cluster minima when the equal-share targets exceed the page', () => {
  const number = floorColumn(86, 832, 832, 832);
  expect(planDocumentTable(1000, [floorColumn(300, 300, 300), number, number]))
    .toEqual({ widths: [460, 269, 271], halfPoints: 16 });
});

it('measures the one-line label and wide digits before protecting the fallback grid', async () => {
  const amount = '12,738,166';
  const table = { type: 'table', headers: ['合计', ...Array(9).fill('值')],
    rows: [['一二三四五六七八九十', ...Array(5).fill(amount + '元'), ...Array(4).fill(amount)]] };
  const { document } = fittedRequest('pdf', table);
  const metrics = documentFontMetrics(async (_language, style) => [tableFitFont(style, '值元', 600)]);
  await expect(measureDocumentTable(document.blocks[0] as AuthorTable, 9026, metrics))
    .resolves.toEqual({ widths: [...Array(9).fill(902), 908], halfPoints: 16 });
});

it.each([
  ['12,738,166 元', '12,738,166'], ['12,738,166元', '12,738,166'], ['1,234 万元', '1,234'], ['1,234万元', '1,234'],
  ['¥12,738,166 元', '¥12,738,166'], ['(1,234) 元', '(1,234)'], ['10 kg', '10'], ['12.5 %', '12.5'],
  ['12,738,166 USD', '12,738,166'], ['−12.5  kg', '−12.5'],
  ['1.2亿元', '1.2'], ['1.2 亿', '1.2'], ['1,234万', '1,234'], ['500 百万元', '500'], ['12,738 美元', '12,738'],
  ['12,738 加元', '12,738'], ['35 人', '35'], ['12 个月', '12'], ['3.5 倍', '3.5'], ['120 吨', '120'],
  ['12.5‰', '12.5'], ['12.5％', '12.5'], ['25 °C', '25'], ['25 °Ｆ', '25'], ['3 pts', '3'], ['3 ＰＴＳ', '3'],
  ['C$12,738', 'C$12,738'], ['−CA$ 12,738', '−CA$ 12,738'], ['(US$1,234) 万', '(US$1,234)'],
  ['HK$12,738.50', 'HK$12,738.50'], ['A$12,738', 'A$12,738'], ['CN￥12,738', 'CN￥12,738'], ['JP¥12,738', 'JP¥12,738'],
  ['$1,234万', '$1,234'], ['¥1.2 亿', '¥1.2'], ['￡ 12,738', '￡ 12,738'], ['＄12,738', '＄12,738'],
])('classifies the entire trimmed cell %s as a quantity across runs', (text, number) => {
  const { clusters, issues } = admitDocumentText([
    { text: ' ' + number, bold: true, language: 'zh-Hans' },
    { text: text.slice(number.length) + ' ', bold: false, language: 'zh-Hans' },
  ]);
  expect(issues).toEqual([]);
  expect(documentTableQuantity(clusters)).toEqual({ start: 1, numberEnd: 1 + number.length, end: 1 + text.length });
});

it('indexes a short unit in shaped clusters even when it uses multiple code units', () => {
  for (const value of ['10 e\u0301', '10 𠀀']) {
    const { clusters, issues } = admitDocumentText([{ text: value, bold: false, language: 'zh-Hans' }]);
    expect(issues).toEqual([]);
    expect(documentTableQuantity(clusters)).toEqual({ start: 0, numberEnd: 2, end: 4 });
  }
});

it.each(['3 年内完成全部项目', '12 quarterly reports for review', '12 reports', '1,23 kg', '1,234', '1,234\nkg', '1,234\u00a0kg',
  '£  1,234', '£\u00a01,234', 'C$1,234 reports', '12 kg per day'])
  ('leaves %s on the ordinary wrapping path', text => {
    const { clusters } = admitDocumentText([{ text, bold: false, language: 'zh-Hans' }]);
    expect(documentTableQuantity(clusters)).toBeUndefined();
  });
