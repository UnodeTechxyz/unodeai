import { describe, expect, it } from 'vitest';
import Ajv from 'ajv';
import { DOCUMENT_AUTHORING_GUIDANCE, WRITE_DOCUMENT_PARAMETERS, WRITE_DOCUMENT_DESCRIPTION, documentDraftCall, isDocumentDraftPart } from '../DocumentTool';

it('gives document authors currency formatting guidance without inferring a currency', () => {
  expect(DOCUMENT_AUTHORING_GUIDANCE).toContain('In any language, put currency signs before amounts ($, C$, £, €, ¥), omit trailing currency words, and keep scale units as needed ($1.2亿).');
  expect(DOCUMENT_AUTHORING_GUIDANCE).toContain('For currencies sharing a sign, use distinct prefixes throughout (US$, C$, HK$, CN¥, JP¥). Name an ambiguous currency once in a title, header or note.');
  expect(DOCUMENT_AUTHORING_GUIDANCE).toContain('Follow user formats, preserve quotes and legal amounts, and never infer an unstated currency.');
});
import { validateDocumentRequest } from '../DocumentValidation';
import { documentInput } from '../../../backend/__tests__/documentRouteFixtures';

describe('the shared structured document model schema', () => {
  it('advertises one body and permits Markdown only for unbound reports', () => {
    const validate = new Ajv({ strict: false }).compile(WRITE_DOCUMENT_PARAMETERS);
    const input = { ...documentInput('docx'), template: 'report-v1', document: { markdown: '# Report' } };
    expect(validate(input)).toBe(true);
    expect(validateDocumentRequest(input).document.blocks[0].type).toBe('heading');
    for (const invalid of [{ ...input, template: 'contract-v1' }, { ...input, source_bindings: [] },
      { ...input, document: { ...input.document, blocks: [] } }]) {
      expect(() => validateDocumentRequest(invalid)).toThrow(expect.objectContaining({ location: 'document.markdown' }));
    }
  });
  it('D3 I3 accepts both documented forms through the advertised schema and leaves body choice to runtime', () => {
    for (const key of ['if', 'then', 'not']) expect(WRITE_DOCUMENT_PARAMETERS).not.toHaveProperty(key);
    const document = WRITE_DOCUMENT_PARAMETERS.properties.document;
    for (const key of ['oneOf', 'anyOf', 'if', 'then', 'not']) expect.soft(document).not.toHaveProperty(key);
    expect(document.properties.markdown.description).toContain('report-v1');
    const validate = new Ajv({ strict: false }).compile(WRITE_DOCUMENT_PARAMETERS);
    const input = { ...documentInput('docx'), template: 'report-v1' };
    expect(validate(input)).toBe(true);
    expect(validate({ ...input, document: { markdown: '# Report' } })).toBe(true);
    for (const body of [{ markdown: '# Report', blocks: input.document.blocks }, {}]) {
      const invalid = { ...input, document: body };
      expect.soft(validate(invalid)).toBe(true);
      expect(() => validateDocumentRequest(invalid)).toThrow();
    }
  });
  it('accepts every supported block and language run, with exactly the runtime-required top-level fields', () => {
    const validate = new Ajv({ strict: false }).compile(WRITE_DOCUMENT_PARAMETERS);
    const input = documentInput('docx');
    input.document.blocks = [
      ...input.document.blocks, { type: 'clause', label: '1.', content: [{ text: '條款', language: 'zh-Hant' }] },
      { type: 'table', headers: ['A', [{ text: 'B' }]], rows: [['one', 'two']] },
      { type: 'page-break' }, { type: 'signature', parties: [{ label: 'SIGN', name: [{ text: 'NAME' }] }] },
    ] as any;
    expect(validate(input)).toBe(true); expect(() => validateDocumentRequest(input)).not.toThrow();
    expect(validate({ ...input, document: { ...input.document, rawXml: '<x/>' } })).toBe(false);
    expect(validate({ ...input, receipt: { sha256: 'forged' } })).toBe(false);
    expect(validate({ ...input, format: 'html' })).toBe(false);
    expect(validate({ ...input, document: { ...input.document, blocks: [{ type: 'paragraph', content: 'not inline runs' }] } })).toBe(false);
  });
  // v0.9.99: the schema advertises no length or count maximum; only Word's 63-column table limit remains.
  it('advertises only the chart field and Word 63-column limits, and offers draft parts in a short description', () => {
    const maxima = [...JSON.stringify(WRITE_DOCUMENT_PARAMETERS).matchAll(/"max(?:Items|Length)":(\d+)/g)].map(match => Number(match[1]));
    expect(maxima).toEqual([1, 63, 63]); // Chart selection is one field, not a document length cap.
    const validate = new Ajv({ strict: false }).compile(WRITE_DOCUMENT_PARAMETERS);
    const input = documentInput('docx');
    input.document.blocks = [
      ...Array.from({ length: 1001 }, () => ({ type: 'paragraph', content: Array.from({ length: 129 }, () => ({ text: 'a' })) })),
      { type: 'table', headers: Array(9).fill('h'), rows: Array.from({ length: 501 }, () => Array(9).fill('c')) },
      { type: 'signature', parties: Array.from({ length: 5 }, (_, i) => ({ label: `P${i}` })) },
    ] as any;
    expect(validate(input)).toBe(true);
    expect(validate({ ...input, draft: 'contract', final: true, document: { ...input.document, blocks: [] } })).toBe(true);
    expect(validate({ ...input, document: { ...input.document, blocks: [{ type: 'table', headers: Array(64).fill('h'), rows: [Array(64).fill('c')] }] } })).toBe(false);
    expect(WRITE_DOCUMENT_DESCRIPTION).toContain('final: true');
    expect(documentDraftCall({ draft: 'a' })).toEqual({ name: 'a', final: false });
    expect(documentDraftCall({ draft: 'a', final: true })).toEqual({ name: 'a', final: true });
    expect(documentDraftCall({})).toBeUndefined(); expect(documentDraftCall({ final: true })).toBeUndefined();
    for (const bad of [{ draft: '' }, { draft: 3 }, { draft: 'x'.repeat(201) }, { draft: 'a', final: 'yes' }]) expect(documentDraftCall(bad)).toBe('invalid');
    expect([{ draft: 'a' }, { draft: 'a', final: false }, { draft: 'a', final: true }, {}].map(isDocumentDraftPart)).toEqual([true, true, false, false]);
  });
});

it('admits charts through the model schema and every runtime admission path', () => {
  const input = { ...documentInput('docx'), document: { blocks: [
    { type: 'chart', kind: 'bar', title: 'Chart', categories: ['A'], series: [{ label: 'S', values: [1] }] },
  ] } };
  const validate = new Ajv({ strict: false }).compile(WRITE_DOCUMENT_PARAMETERS);
  expect(validate(input)).toBe(true);
  const binding = { block_index: 0, target: { kind: 'chart', series_index: 0, role: 'values' }, data_from: { transformation_ref: 'ref', fields: ['a'] } };
  expect(validate({ ...input, source_bindings: [binding] })).toBe(true);
  expect(validate({ ...input, source_bindings: [{ ...binding, data_from: { ...binding.data_from, fields: ['a', 'b'] } }] })).toBe(false);
  expect(validate({ ...input, source_bindings: [{ ...binding, target: { ...binding.target, role: 'categories', series_index: 1 } }] })).toBe(false);
  for (const options of [{}, { part: true }, { canonical: true }, { finalizeTitle: true }]) {
    expect(validateDocumentRequest(input, options).document.blocks[0].type).toBe('chart');
  }
});

it('names the exact field and only the paragraph fields allowed by the schema', () => {
  const input = { ...documentInput('docx'), document: { blocks: [{ type: 'paragraph', content: 'x', foo: 1 }] } };
  for (const options of [{}, { part: true }, { canonical: true }, { finalizeTitle: true }]) {
    expect(() => validateDocumentRequest(input, options)).toThrow(expect.objectContaining({
      location: 'document.blocks[0].foo', issue: 'Unexpected field. Allowed: type, content.', code: 'invalid-input',
    }));
  }
});
