import { expect, it } from 'vitest';
import Ajv from 'ajv';
import { validateDocumentRequest } from '../DocumentValidation';
import { DocumentInputFailure, documentTexts, documentPlainText, type DocumentChart } from '../DocumentContracts';
import { DOCUMENT_CHART_BLOCK_SCHEMA } from '../DocumentTool';
import { admitDocumentLayout, documentIssueLocation, documentLayoutWarnings } from '../DocumentLayoutAdmission';
import { DocumentDraftStore } from '../DocumentDraftStore';
import { DOCUMENT_CHART_TARGET_SCHEMA } from '../DocumentChartBindingProposal';
import { validateDocumentSourceBindings } from '../DocumentDataBinding';

const chart = () => ({ type: 'chart', kind: 'bar', title: 'Chart', categories: ['Q1', 'Q1'],
  series: [{ label: 'Series', values: [-2.5, 0] }], x_label: 'X', y_label: 'Y', source_note: 'Note' });
const input = (blocks: unknown[]) => ({ schema_version: 1, path: 'chart.docx', format: 'docx', template: 'report-v1',
  document: { language: 'en', blocks } });
const canonical = (block: unknown) => validateDocumentRequest(input([block])).document.blocks[0] as DocumentChart;
function refusal(block: unknown, location: string, issue?: string) {
  try { canonical(block); throw new Error('accepted invalid chart'); }
  catch (error) {
    expect(error).toBeInstanceOf(DocumentInputFailure);
    expect(error).toMatchObject({ code: 'invalid-input', location: 'document.blocks[0]' + location, ...(issue ? { issue } : {}) });
  }
}

it('canonicalizes ordered duplicate labels, styles, signed values and negative zero, without trimming', () => {
  const raw = { ...chart(), categories: [' Q1 ', [{ text: 'Q1', bold: true, language: 'zh-tw' }]], series: [{ label: 'A', values: [-0, 3.25] }], data_table: true };
  const result = canonical(raw);
  expect(result.categories).toEqual([[{ text: ' Q1 ', bold: false, language: 'en' }], [{ text: 'Q1', bold: true, language: 'zh-Hant' }]]);
  expect(result.series[0].values).toEqual([0, 3.25]); expect(result.data_table).toBe(true);
  const request = validateDocumentRequest(input([raw]));
  expect(validateDocumentRequest(request, { canonical: true })).toEqual(request);
  expect(documentTexts(request.document).map(documentPlainText)).toEqual(['', 'Chart', ' Q1 ', 'Q1', 'A', 'X', 'Y', 'Note']);
  expect(validateDocumentRequest(input(Array.from({ length: 1001 }, chart))).document.blocks).toHaveLength(1001);
});

it('rejects exact chart shape, count, sparse points and nonfinite values at their fields', () => {
  refusal({ ...chart(), kind: 'pie' }, '.kind', 'Use bar or line.');
  refusal({ ...chart(), kind: undefined }, '.kind', 'Use bar or line.');
  for (const field of ['categories', 'series']) for (const value of [undefined, [], null, 'bad'])
    refusal({ ...chart(), [field]: value }, '.' + field);
  refusal({ ...chart(), categories: Array(2) }, '.categories[0]', 'Expected chart text.');
  refusal({ ...chart(), series: Array(1) }, '.series[0]', 'Expected a series object.');
  refusal({ ...chart(), extra: true }, '');
  refusal({ ...chart(), series: [null] }, '.series[0]');
  refusal({ ...chart(), series: [{ label: 'A', values: [1, 2], extra: 1 }] }, '.series[0]');
  for (const values of [undefined, null, [1], [1, 2, 3], '12'])
    refusal({ ...chart(), series: [{ label: 'A', values }] }, '.series[0].values', 'Supply exactly one numeric value per category.');
  for (const value of [NaN, Infinity, -Infinity, null, '1', false, undefined])
    refusal({ ...chart(), series: [{ label: 'A', values: [1, value] }] }, '.series[0].values[1]', 'Supply a finite number.');
  refusal({ ...chart(), series: [{ label: 'A', values: Array(2) }] }, '.series[0].values[0]', 'Supply a finite number.');
  refusal({ ...chart(), data_table: 'true' }, '.data_table');
});

it('rejects invisible or blank chart labels and uses existing text errors', () => {
  for (const label of ['', '  ', '\u200b\ufe0f', [{ text: '\u00a0' }]])
    refusal({ ...chart(), series: [{ label, values: [1, 2] }] }, '.series[0].label', 'Supply nonempty visible chart text.');
  for (const field of ['title', 'x_label', 'y_label', 'source_note']) {
    refusal({ ...chart(), [field]: ' ' }, '.' + field, 'Supply nonempty visible chart text.');
    refusal({ ...chart(), [field]: 'a\nb' }, '.' + field);
  }
  refusal({ ...chart(), categories: ['A', '\u0000'] }, '.categories[1]');
  refusal({ ...chart(), title: [{ text: 'X', bold: 'yes' }] }, '.title.bold');
  refusal({ ...chart(), title: [{ text: 'X', language: 5 }] }, '.title');
});

it('admits chart texts and reports their field in the existing layout policy', () => {
  const request = validateDocumentRequest(input([{ ...chart(), categories: ['A', 'B\u202e'] }]));
  const issue = admitDocumentLayout(request.document).fields.flatMap(field => field.issues)[0];
  expect(documentIssueLocation(request.document, issue)).toBe('block 1, categories[1], run 1, character 2');
  expect(documentLayoutWarnings(request.document)).toMatchObject([{ code: 'reader-layout-unverified', chartFields: ['block 1, categories[1]'] }]);
  expect(admitDocumentLayout(request.document).fields.length).toBeGreaterThan(documentTexts(request.document).length);
});

it('validates the isolated schema and keeps draft parts in order including heading promotion', async () => {
  const valid = new Ajv({ strict: false, strictNumbers: true }).compile(DOCUMENT_CHART_BLOCK_SCHEMA);
  expect(valid(chart())).toBe(true); expect(valid({ ...chart(), data_table: true })).toBe(true);
  expect(valid({ ...chart(), kind: 'pie' })).toBe(false);
  const store = new DocumentDraftStore();
  try {
    const first = validateDocumentRequest(input([{ type: 'heading', level: 1, content: [{ text: 'TITLE' }] }, chart()]), { part: true });
    const second = validateDocumentRequest(input([{ ...chart(), kind: 'line' }, { type: 'signature', parties: [{ label: 'P' }] }]), { part: true });
    await store.append('d', first.document.blocks); await store.append('d', second.document.blocks);
    const assembled = validateDocumentRequest(input((await store.read('d'))!.blocks), { finalizeTitle: true });
    expect(documentPlainText(assembled.document.title!)).toBe('TITLE');
    expect(assembled.document.blocks.map(b => b.type)).toEqual(['chart', 'chart', 'signature']);
    expect(assembled.document.blocks[1]).toEqual(second.document.blocks[0]);
  } finally { await store.discardAll(); }
});

it('validates chart target shape and scope in runtime binding', () => {
  const block = canonical(chart()); const target = { kind: 'chart', series_index: 0, role: 'values' };
  const binding = { block_index: 0, target, data_from: { transformation_ref: 'transformation-test', fields: ['a'], rows: { first: 1, last: 2 } } };
  const schema = new Ajv({ strict: false }).compile(DOCUMENT_CHART_TARGET_SCHEMA);
  expect(schema(target)).toBe(true); expect(schema({ ...target, series_index: -1 })).toBe(false);
  expect(schema({ ...target, series_index: 1, role: 'categories' })).toBe(false);
  expect(validateDocumentSourceBindings([binding], [block])).toEqual([binding]);
  expect(() => validateDocumentSourceBindings([binding, binding], [block])).toThrow('invalid-input');
  expect(() => validateDocumentSourceBindings([{ ...binding, target: { ...target, series_index: 1 } }], [block])).toThrow('invalid-input');
  expect(() => validateDocumentSourceBindings([{ ...binding, data_from: { ...binding.data_from, fields: ['a', 'b'] } }], [block])).toThrow('invalid-input');
  expect(validateDocumentRequest({ ...input([block]), source_bindings: [binding] }).source_bindings).toEqual([binding]);
});

it('validates the practical per-chart category by series point bound', () => {
  const categories = Array(100).fill('Q');
  const series = Array.from({ length: 100 }, () => ({ label: 'A', values: Array(100).fill(0) }));
  expect(canonical({ ...chart(), categories, series }).series).toHaveLength(100);
  refusal({ ...chart(), categories, series: [...series, series[0]] }, '.series', 'Supply at most 10000 category x series points per chart.');
});
