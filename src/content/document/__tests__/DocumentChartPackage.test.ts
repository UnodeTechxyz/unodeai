import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import { posix } from 'node:path';
import { SaxesParser } from 'saxes';
import { renderDocx } from '../DocxRenderer';
import { checkDocxCharts } from '../DocxChartCheck';
import { projectCategoryLabels, projectDocumentChart } from '../DocumentChartProjection';
import { type CanonicalDocumentRequest, type DocumentChart, type DocumentText } from '../DocumentContracts';

const t = (text: string, language = 'en', bold = false): DocumentText => [{ text, language, bold }];
const sample = (kind: 'bar' | 'line' = 'bar'): DocumentChart => ({
  type: 'chart', kind, title: [...t('Title & <chart>'), ...t('\u65e5\u672c', 'ja', true)], categories: [t('Q1'), t('\u65e5\u672c\u8a9e', 'ja'), t('\u5b63\u5ea6 _x0041_ \ud840\udc00', 'zh-Hans'), t('Q1')],
  series: [{ label: t('A'), values: [-2.5, 0, 3.25, 3.25] }, { label: t('B'), values: [1, 1, 1, 1] }],
  x_label: t('Period'), y_label: t('Value'), source_note: t('Supplied note \u5b63\u5ea6', 'zh-Hans', true)
});
const chartRequest = (...blocks: DocumentChart[]): CanonicalDocumentRequest => ({
  schema_version: 1, path: 'chart.docx', format: 'docx', template: 'report-v1', document: { page: 'a4', language: 'en', blocks }
});
const makeZip = () => new (require('yazl').ZipFile)();
const render = async (...charts: DocumentChart[]) => renderDocx(chartRequest(...charts), makeZip);
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');


async function assertPackageGraph(zip: JSZip) {
  const members = Object.values(zip.files).filter(file => !file.dir);
  const overrides = new Set<string>(); const defaults = new Set<string>();
  const types = new SaxesParser({ xmlns: true });
  types.on('opentag', tag => {
    const attrs = Object.fromEntries(Object.values(tag.attributes).map(a => [a.local, a.value]));
    if (tag.local === 'Default') defaults.add(attrs.Extension);
    if (tag.local === 'Override') { expect(zip.file(attrs.PartName.slice(1))).not.toBeNull(); overrides.add(attrs.PartName); }
  });
  types.write(await zip.file('[Content_Types].xml')!.async('string')).close();
  for (const file of members) {
    if (file.name === '[Content_Types].xml') continue;
    expect(overrides.has('/' + file.name) || defaults.has(file.name.split('.').at(-1)!)).toBe(true);
    if (!file.name.endsWith('.rels')) continue;
    const ids = new Set<string>();
    const base = file.name === '_rels/.rels' ? '.' : posix.dirname(posix.dirname(file.name));
    const parser = new SaxesParser({ xmlns: true });
    parser.on('opentag', tag => {
      if (tag.local !== 'Relationship') return;
      const attrs = Object.fromEntries(Object.values(tag.attributes).map(a => [a.local, a.value]));
      expect(ids.has(attrs.Id)).toBe(false); ids.add(attrs.Id);
      expect(attrs.TargetMode).toBeUndefined();
      expect(attrs.Target).not.toMatch(/^[a-z]+:|^\\/i);
      expect(zip.file(posix.normalize(posix.join(base, attrs.Target)))).not.toBeNull();
    });
    parser.write(await file.async('string')).close();
  }
}

it('checks every emitted cache and linked worksheet cell including zero, full Unicode and distinct chart IDs', async () => {
  const zero = { ...sample(), series: [{ label: t('Zero'), values: [0, 0, 0, 0] }] };
  const singleton = { ...sample('line'), categories: [t('Only')], series: [{ label: t('A'), values: [-3] }] };
  const constant = { ...sample('line'), series: [{ label: t('A'), values: [-3, -3, -3, -3] }] };
  const charts = [sample(), sample('line'), zero, singleton, constant];
  let zipCalls = 0;
  const { bytes } = await renderDocx(chartRequest(...charts), () => { zipCalls++; return makeZip(); });
  expect(zipCalls).toBe(charts.length + 1);
  const zip = await JSZip.loadAsync(bytes);
  await assertPackageGraph(zip);
  const doc = await zip.file('word/document.xml')!.async('string');
  const ct = await zip.file('[Content_Types].xml')!.async('string');
  expect(ct).toContain('Extension="xlsx"');
  const rel = await zip.file('word/_rels/document.xml.rels')!.async('string');
  for (const [i, chart] of charts.entries()) {
    const n = i + 1;
    expect(doc).toContain(`<wp:docPr id="${n}" name="Chart ${n}"/>`);
    expect(doc).toContain(`<c:chart r:id="rIdChart${n}"/>`);
    expect(rel).toContain(`Id="rIdChart${n}"`);
    expect(ct).toContain(`PartName="/word/charts/chart${n}.xml"`);
    const p = projectDocumentChart(chart, i, n, 'en');
    const xml = await zip.file(`word/charts/chart${n}.xml`)!.async('string');
    expect(xml).toContain(`<c:${chart.kind}Chart>`);
    expect(xml).toContain(`<c:max val="${p.axis.max}"/>`);
    expect(xml).toContain(`<c:min val="${p.axis.min}"/>`);
    expect(xml).toContain(`<c:majorUnit val="${p.axis.majorUnit}"/>`);
    expect(xml).toContain(`<c:crossAx val="${n * 2 + 100}"/>`);
    expect(xml).toContain(`<c:crossAx val="${n * 2 + 101}"/>`);
    expect(xml).toContain('<c:legend>');
    expect(xml).toContain('<a:rPr lang="ja" b="1">');
    expect(xml).toContain('Title &amp; &lt;chart&gt;');
    expect(xml).toContain(chart.kind === 'bar' ? '<c:gapWidth val="75"/><c:overlap val="0"/>' : '<c:smooth val="0"/>');
    if (chart.kind === 'bar') {
      const series = xml.match(/<c:ser>.*?<\/c:ser>/g)!;
      expect(series).toHaveLength(chart.series.length);
      for (const ser of series) expect(ser).toContain('</c:spPr><c:invertIfNegative val="0"/><c:cat>');
    } else {
      expect(xml).not.toContain('<c:invertIfNegative');
    }
    const inner = await JSZip.loadAsync(await zip.file(`word/embeddings/chart${n}.xlsx`)!.async('uint8array'));
    await assertPackageGraph(inner);
    expect(Object.keys(inner.files).filter(k => k.startsWith('xl/worksheets/'))).toEqual(['xl/worksheets/sheet1.xml']);
    const worksheet = await inner.file('xl/worksheets/sheet1.xml')!.async('string');
    if (n <= 2) {
      expect(worksheet).toContain('<c r="B3"><v>0</v></c>');
      expect(worksheet).toContain('\u5b63\u5ea6 _x005F_x0041_ \ud840\udc00');
      expect(xml).toContain('<c:pt idx="1"><c:v>0</c:v></c:pt>');
      expect(xml).toContain('\u5b63\u5ea6 _x005F_x0041_ \ud840\udc00');
    }
    expect(Object.keys(inner.files).join(' ')).not.toMatch(/externalLink|vbaProject/i);
  }
  expect(doc).toContain('Source note (supplied): ');
  expect(doc).toContain('Data: supplied');
  const firstDrawing = doc.indexOf('<w:drawing>');
  const firstNote = doc.indexOf('Source note (supplied): ');
  const firstData = doc.indexOf('Data: supplied');
  expect(firstDrawing).toBeLessThan(firstNote); expect(firstNote).toBeLessThan(firstData);
  expect(doc.slice(firstDrawing, firstNote)).toContain('<w:keepNext/><w:keepLines/>');
  expect(doc).not.toContain('<w:tbl>');
  await checkDocxCharts(bytes, charts.map((c, i) => projectDocumentChart(c, i, i + 1, 'en')));
});

it.each(['bar', 'line'] as const)('uses a zero baseline and series legend for a single-series %s chart', async kind => {
  const chart: DocumentChart = { type: 'chart', kind, title: t('Bars'), categories: [t('North'), t('South'), t('East')],
    series: [{ label: t('2026'), values: [12.5, -3, 0.1] }] };
  const zip = await JSZip.loadAsync((await render(chart)).bytes);
  const xml = await zip.file('word/charts/chart1.xml')!.async('string');
  const catAxis = xml.match(/<c:catAx>.*?<\/c:catAx>/)![0];
  expect.soft(catAxis).toContain('<c:crosses val="autoZero"/>');
  expect.soft(catAxis).toContain('<c:tickLblPos val="low"/>');
  const group = xml.match(new RegExp(`<c:${kind}Chart>.*?</c:${kind}Chart>`))![0];
  const grouping = kind === 'bar' ? 'clustered' : 'standard';
  expect.soft(group).toContain(`<c:grouping val="${grouping}"/><c:varyColors val="0"/><c:ser>`);
  const series = group.match(/<c:ser>.*?<\/c:ser>/)![0];
  if (kind === 'bar') {
    expect(series).toContain('</c:spPr><c:invertIfNegative val="0"/><c:cat>');
  } else {
    expect(series).not.toContain('<c:invertIfNegative');
  }
});

it('independently refuses cache-only and embedded-cell corruption in actual ZIPs', async () => {
  const original = (await render(sample())).bytes;
  const p = [projectDocumentChart(sample(), 0, 1, 'en')];
  const changedCache = await JSZip.loadAsync(original);
  const path = 'word/charts/chart1.xml';
  changedCache.file(path, (await changedCache.file(path)!.async('string')).replace('<c:v>0</c:v>', '<c:v>9</c:v>'));
  await expect(checkDocxCharts(await changedCache.generateAsync({ type: 'nodebuffer' }), p)).rejects.toMatchObject({ code: 'worker-exit' });
  const changedCell = await JSZip.loadAsync(original);
  const embedded = 'word/embeddings/chart1.xlsx';
  const inner = await JSZip.loadAsync(await changedCell.file(embedded)!.async('uint8array'));
  const sheet = 'xl/worksheets/sheet1.xml';
  inner.file(sheet, (await inner.file(sheet)!.async('string')).replace('<c r="B3"><v>0</v></c>', '<c r="B3"><v>9</v></c>'));
  changedCell.file(embedded, await inner.generateAsync({ type: 'nodebuffer' }));
  await expect(checkDocxCharts(await changedCell.generateAsync({ type: 'nodebuffer' }), p)).rejects.toMatchObject({ code: 'worker-exit' });
});

it('repeat renders have identical inner and outer ZIP SHA and fixed entry metadata', async () => {
  const first = await render(sample(), sample('line'));
  const second = await render(sample(), sample('line'));
  expect(sha(first.bytes)).toBe(sha(second.bytes));
  const a = await JSZip.loadAsync(first.bytes); const b = await JSZip.loadAsync(second.bytes);
  for (const n of [1, 2]) {
    const path = `word/embeddings/chart${n}.xlsx`;
    const x = await a.file(path)!.async('uint8array'); const y = await b.file(path)!.async('uint8array');
    expect(sha(x)).toBe(sha(y));
    for (const zip of [a, await JSZip.loadAsync(x)]) for (const entry of Object.values(zip.files)) expect(entry.date.toISOString()).toBe('2000-01-01T00:00:00.000Z');
  }
});

it('adds only explicitly requested data tables, wide when measured columns fit and long otherwise', async () => {
  const xml = async (chart: DocumentChart) => (await JSZip.loadAsync((await render(chart)).bytes)).file('word/document.xml')!.async('string');
  expect(await xml(sample())).not.toContain('<w:tbl>');
  expect(await xml({ ...sample(), data_table: false })).not.toContain('<w:tbl>');
  const wide = await xml({ ...sample(), data_table: true });
  const rows = wide.match(/<w:tr>.*?<\/w:tr>/g)!;
  expect(rows).toHaveLength(5);
  expect(rows[0]).toContain('<w:tblHeader/>');
  expect(rows[0]).toContain('>Category<'); expect(rows[0]).toContain('>A<'); expect(rows[0]).toContain('>B<');
  expect(rows[2]).toContain('>0<');
  expect(rows[0].match(/<w:tc>/g)).toHaveLength(3);
  const long = await xml({ ...sample(), data_table: true, series: [{ label: t('W'.repeat(100)), values: [0, 1, 2, 3] }, ...sample().series] });
  const longRows = long.match(/<w:tr>.*?<\/w:tr>/g)!;
  expect(longRows).toHaveLength(13); expect(longRows[0]).toContain('<w:tblHeader/>'); expect(longRows[0]).toContain('>Series<'); expect(longRows[0]).toContain('>Value<');
  expect(longRows[0].match(/<w:tc>/g)).toHaveLength(5);
});

it('rejects oversized charts before allocating a ZIP rather than silently truncating points', async () => {
  const chart = { ...sample(), categories: Array.from({ length: 101 }, () => t('Q')), series: Array.from({ length: 100 }, () => ({ label: t('A'), values: Array(101).fill(0) })) };
  let calls = 0;
  await expect(renderDocx(chartRequest(chart), () => { calls++; return makeZip(); })).rejects.toMatchObject({ code: 'invalid-input', blockIndex: 0, location: 'document.blocks[0].series' });
  expect(calls).toBe(0);
});

it('serializes Chinese Edit Data and verification tables while keeping native chart numbers exact', async () => {
  const chart: DocumentChart = { ...sample(), data_table: true, categories: [t('A'), t('B'), t('C')],
    series: [{ label: t('Exact'), values: [11464349.5, 2.4497017, -1e-8] }] };
  const long = { ...chart, series: [{ ...chart.series[0], label: t('W'.repeat(100)) }] };
  const request = chartRequest(chart, long);
  request.document.language = 'zh-Hans';
  const rendered = renderDocx(request, makeZip);
  await expect(rendered).resolves.toHaveProperty('bytes');
  const zip = await JSZip.loadAsync((await rendered).bytes);
  const body = await zip.file('word/document.xml')!.async('string');
  expect(body).toMatch(/w:eastAsia="Microsoft YaHei"[^>]*\/><w:lang w:val="zh-Hans" w:eastAsia="zh-Hans"\/>(?:<w:b\/>)?<\/w:rPr><w:t xml:space="preserve">来源说明（由作者提供）：<\/w:t>/);
  expect(body.indexOf('<c:chart r:id="rIdChart1"/>')).toBeLessThan(body.indexOf('来源说明'));
  expect(body.indexOf('来源说明')).toBeLessThan(body.indexOf('数据：由作者提供'));
  expect(body.indexOf('数据：由作者提供')).toBeLessThan(body.indexOf('<w:tbl>'));
  const tables = body.match(/<w:tbl>.*?<\/w:tbl>/g)!;
  expect(tables).toHaveLength(2);
  for (const token of ['11,464,349.5', '2.4497017', '-1e-8']) {
    for (const table of tables) expect(table).toContain('>' + token + '<');
  }
  expect(tables[0]).toMatch(/<w:tblHeader\/>.*?>类别<.*?>Exact</);
  expect(tables[1]).toMatch(/<w:tblHeader\/>.*?>类别编号<.*?>类别<.*?>系列编号<.*?>系列<.*?>数值</);
  const chartPath = 'word/charts/chart1.xml';
  const xml = await zip.file(chartPath)!.async('string');
  expect(xml).toContain('<c:numFmt formatCode="[$-409]#,##0" sourceLinked="0"/>');
  const inner = await JSZip.loadAsync(await zip.file('word/embeddings/chart1.xlsx')!.async('uint8array'));
  const sheet = await inner.file('xl/worksheets/sheet1.xml')!.async('string');
  expect(sheet).toMatch(/<c r="A1" t="inlineStr"><is><t[^>]*>类别<\/t><\/is><\/c>/);
  for (const token of ['11464349.5', '2.4497017', '-1e-8']) {
    expect(xml).toContain('<c:v>' + token + '</c:v>');
    expect(sheet).toContain('<v>' + token + '</v>');
  }
  zip.file(chartPath, xml.replace('sourceLinked="0"', 'sourceLinked="1"'));
  await expect(checkDocxCharts(await zip.generateAsync({ type: 'nodebuffer' }),
    [chart, long].map((block, index) => projectDocumentChart(block, index, index + 1, request.document.language))))
    .rejects.toMatchObject({ code: 'worker-exit' });
});

const dense = (kind: DocumentChart['kind'], count: number): DocumentChart => ({
  ...sample(kind), categories: Array.from({ length: count }, (_, i) => t(`Q${String(i + 1).padStart(3, '0')}`)),
  series: [{ label: t('A'), values: Array.from({ length: count }, (_, i) => [-2, 0, 3, 1][i % 4]) },
    { label: t('B'), values: Array.from({ length: count }, (_, i) => i % 4) }],
});

it('thins labels, not points, for a 36-category bar and 120-category line chart', async () => {
  const charts = [dense('bar', 36), dense('line', 120)];
  const { bytes } = await render(...charts);
  const zip = await JSZip.loadAsync(bytes);
  const projections = charts.map((chart, i) => projectDocumentChart(chart, i, i + 1, 'en'));
  // Read-back checks every indexed category and numeric cache point, formula and linked worksheet cell.
  await checkDocxCharts(bytes, projections);
  for (const [i, p] of projections.entries()) {
    const k = [4, 11][i];
    const xml = await zip.file(`word/charts/chart${i + 1}.xml`)!.async('string');
    expect(xml).toContain(`<c:${p.kind}Chart>`);
    expect(xml).toContain(`<c:tickLblSkip val="${k}"/><c:tickMarkSkip val="${k}"/>`);
    // A4 body 9026 twips, tick width 378 and margin 700; Q001 is 690 twips at 10pt.
    const labels = projectCategoryLabels(p, 7948, p.categories.map(() => 690));
    expect(labels.categoryLabelInterval).toBe(k);
    expect(labels.labelIndices).toEqual(Array.from({ length: Math.ceil(p.categories.length / k) }, (_, j) => j * k));
    for (const [j, series] of p.series.entries()) {
      expect(series.points).toHaveLength(charts[i].categories.length);
      expect(series.values).toEqual(charts[i].series[j].values);
    }
  }
});

it('refuses grouped bars below the 20-twip mark width, not at the old label slot limit', async () => {
  // At a 7948-twip plot width and two series with a 75% gap, 144 categories give 20.07 twips
  // per bar, whereas 145 give 19.93. A line chart has no corresponding minimum separation.
  await expect(render(dense('bar', 144))).resolves.toMatchObject({ stats: { format: 'docx' } });
  await expect(render(dense('bar', 145))).rejects.toMatchObject({ code: 'layout-unrepresentable', blockIndex: 0 });
  await expect(render(dense('line', 145))).resolves.toMatchObject({ stats: { format: 'docx' } });
});
