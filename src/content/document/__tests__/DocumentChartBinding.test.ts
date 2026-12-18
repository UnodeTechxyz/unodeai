import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import JSZip from 'jszip';
import { WorkbookTableWriter } from '../../WorkbookTable';
import type { WorkbookDatum } from '../../WorkbookAggregate';
import type { WorkbookBindingInput } from '../../WorkbookBinding';
import { bindDocumentData } from '../DocumentDataBinding';
import { validateDocumentRequest } from '../DocumentValidation';
import { renderDocx } from '../DocxRenderer';
import { checkDocumentData } from '../DocumentDataCheck';
import { parseDocumentDataFacts } from '../DocumentDataFacts';

const ref = 'transformation-' + randomUUID();
const snapshot = 'workbook-' + randomUUID();
const target = { kind: 'chart', series_index: 0, role: 'values' };
const number = (numerator: string, denominator = '1'): WorkbookDatum => ({ kind: 'number', exact: { numerator, denominator } });
function request(role: string = 'values', index = 0, count = 2) {
  return { schema_version: 1, path: 'proof.docx', format: 'docx', template: 'report-v1', document: { language: 'en', blocks: [
    { type: 'chart', kind: 'bar', title: 'Chart', categories: Array(count).fill('A'), source_note: 'User note',
      series: [{ label: 'S1', values: Array(count).fill(9) }, { label: 'S2', values: Array(count).fill(3) }] },
  ] }, source_bindings: [{ block_index: 0, target: { ...target, role, series_index: index },
    data_from: { transformation_ref: ref, fields: ['value'] } }] };
}
async function withTable(values: WorkbookDatum[], work: (input: WorkbookBindingInput) => Promise<void> | void, partial = false) {
  const root = await mkdtemp(join(tmpdir(), 'unode-chart-binding-'));
  try {
    const table = join(root, 'table'); await mkdir(table);
    const writer = new WorkbookTableWriter(table, ['value']);
    let manifest;
    try {
      for (const value of values) writer.append({ cells: { value }, repeat: 1 });
      manifest = { table: { ...writer.info('table'), partial }, source_reads: [{ snapshot_ref: snapshot, source_sha256: 'a'.repeat(64) }] };
    } finally { writer.close(); }
    await work({ directory: root, transformationRef: ref, dataRef: 'data-test', bytes: 100, manifest } as WorkbookBindingInput);
  } finally { await rm(root, { recursive: true, force: true }); }
}

it('rejects a nonzero categories target at the exact target location', () => {
  expect(() => validateDocumentRequest(request('categories', 1))).toThrow(expect.objectContaining({ location: 'source_bindings[0].target' }));
  expect(validateDocumentRequest(request('categories', 0)).source_bindings?.[0].target).toMatchObject({ role: 'categories', series_index: 0 });
});

it('refuses unresolved and structural cells without fabricating zero', async () => {
  for (const cell of [{ kind: 'missing', reason: 'blank-cell' }, { kind: 'merged', from: 'A1' }, { kind: 'error', code: '#DIV/0!' }] as WorkbookDatum[]) {
    await withTable([cell, number('1')], input => {
      expect(() => bindDocumentData(validateDocumentRequest(request()), [input])).toThrow(expect.objectContaining({ bindingIssue: 'source-chart-partial' }));
    });
  }
  await withTable([number('1'), number('2')], input => {
    expect(() => bindDocumentData(validateDocumentRequest(request()), [input])).toThrow(expect.objectContaining({ bindingIssue: 'source-chart-partial' }));
  }, true);
  for (const cell of [number('1', '3'), { kind: 'string', text: '10%' }, number('9007199254740993')] as WorkbookDatum[]) {
    await withTable([cell, number('1')], input => {
      expect(() => bindDocumentData(validateDocumentRequest(request()), [input])).toThrow(expect.objectContaining({ bindingIssue: 'source-chart-unrepresentable' }));
    });
  }
});

it('retains the supplied note label and checks both editable chart representations with digest-bound scope', async () => {
  await withTable([number('1', '10'), number('-5', '2')], async input => {
    const bound = bindDocumentData(validateDocumentRequest(request()), [input]);
    const rendered = await renderDocx(bound.request, () => new (require('yazl').ZipFile)());
    const zip = await JSZip.loadAsync(rendered.bytes);
    const xml = await zip.file('word/document.xml')!.async('string');
    expect(xml).toContain('Source note (supplied): '); expect(xml).toContain('User note');
    expect(xml).toContain('Categories: supplied'); expect(xml).toContain('Series 2 values: supplied');
    expect(xml).toContain('Series 1 values: Verified source: ' + ref);
    expect(xml).toContain(snapshot + ' SHA-256 ' + 'a'.repeat(64)); expect(xml).toContain('value rows 1\u20132; 2 supplied differences corrected');
    const facts = await checkDocumentData(rendered.bytes, bound.expectations, 'docx', bound.request);
    expect(facts).toMatchObject([{ chart: 1, target, supplied: { differences: 2 }, output: { status: 'passed', compared_cells: 2 } }]);
    const digest = facts[0].output!.package_sha256;
    expect(parseDocumentDataFacts(facts, digest, 'docx')).toEqual(facts);
    const changed = structuredClone(facts); changed[0].output!.package_sha256 = 'f'.repeat(64);
    expect(parseDocumentDataFacts(changed, digest, 'docx')).toBeUndefined();
    const chart = await zip.file('word/charts/chart1.xml')!.async('string');
    zip.file('word/charts/chart1.xml', chart.replace(/<c:majorUnit val="[^"]+"\/>/, '<c:majorUnit val="99"/>'));
    await expect(checkDocumentData(await zip.generateAsync({ type: 'nodebuffer' }), bound.expectations, 'docx', bound.request))
      .rejects.toMatchObject({ code: 'worker-exit' });
    zip.file('word/charts/chart1.xml', chart.replace('<c:v>0.1</c:v>', '<c:v>0.2</c:v>'));
    await expect(checkDocumentData(await zip.generateAsync({ type: 'nodebuffer' }), bound.expectations, 'docx', bound.request))
      .rejects.toMatchObject({ code: 'worker-exit' });
  });
});

it('localizes mixed source scopes and checks the bound Chinese package against its declared language', async () => {
  await withTable([number('1'), number('2'), number('3')], async input => {
    const args = request();
    args.document.language = 'zh';
    const bound = bindDocumentData(validateDocumentRequest({ ...args, source_bindings: [{
      ...args.source_bindings[0],
      data_from: { ...args.source_bindings[0].data_from, rows: { first: 2, last: 3 } },
    }] }), [input]);
    const rendered = await renderDocx(bound.request, () => new (require('yazl').ZipFile)());
    const zip = await JSZip.loadAsync(rendered.bytes);
    const xml = await zip.file('word/document.xml')!.async('string');
    expect(xml).toContain('类别：由作者提供');
    expect(xml).toContain('系列 2 的数值：由作者提供');
    expect(xml).toContain('系列 1 的数值：已核验来源：' + ref);
    expect(xml).toContain(snapshot + ' SHA-256 ' + 'a'.repeat(64) + '; value 第 2–3 行; 已更正 2 处作者提供的数据差异');
    expect(xml.match(/已核验来源/g)).toHaveLength(1);
    expect(await checkDocumentData(rendered.bytes, bound.expectations, 'docx', bound.request))
      .toMatchObject([{ chart: 1, target, output: { status: 'passed', compared_cells: 2 } }]);
  });
});
