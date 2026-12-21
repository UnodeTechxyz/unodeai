import { PDF_FALLBACK_GUIDANCE } from './PdfFallback';
import { DOCUMENT_CHART_TARGET_SCHEMA } from './DocumentChartBindingProposal';
/** Shared model schema; no renderer/library imports on the host or CLI path. */
const run = { type: 'object', additionalProperties: false, properties: {
  text: { type: 'string' }, bold: { type: 'boolean' }, language: { type: 'string' },
}, required: ['text'] };
// v0.9.99: no advertised length or count maxima. Word's 63-column table limit is the one real structural maximum.
const inline = { type: 'array', minItems: 1, items: run };
const text = { anyOf: [{ type: 'string' }, inline] };
const block = (type: string, properties: object, required: string[]) => ({ type: 'object', additionalProperties: false,
  properties: { type: { type: 'string', enum: [type] }, ...properties }, required: ['type', ...required] });

export const DOCUMENT_CHART_BLOCK_SCHEMA = block('chart', {
  kind: { type: 'string', enum: ['bar', 'line'] }, title: text,
  categories: { type: 'array', minItems: 1, items: text },
  series: { type: 'array', minItems: 1, items: { type: 'object', additionalProperties: false,
    properties: { label: text, values: { type: 'array', minItems: 1, items: { type: 'number' } } }, required: ['label', 'values'] } },
  x_label: text, y_label: text, source_note: text, data_table: { type: 'boolean' },
}, ['kind', 'title', 'categories', 'series']);

export const WRITE_DOCUMENT_TOOL = 'write_document';
export const isDocumentToolCardName = (name: string) => name === WRITE_DOCUMENT_TOOL || /^mcp__[a-z0-9_-]+__write_document$/i.test(name);
export function hasMarkdownDocumentBody(input: unknown): boolean {
  if (!input || typeof input !== 'object' || !('document' in input)) return false;
  return !!input.document && typeof input.document === 'object' && Object.hasOwn(input.document, 'markdown');
}
export const DOCUMENT_PARAGRAPH_EXAMPLE = 'Paragraph example: {"type":"paragraph","content":[{"text":"Example"}]}.';
export const MARKDOWN_BODY_INPUT_ISSUE = 'Use a Markdown string with report-v1 and omit blocks and source_bindings. For contracts, charts, signatures and workbook bindings use structured blocks.';
/** v0.9.99: how a model builds a long document without putting all of it in one tool argument. */
export const WRITE_DOCUMENT_DRAFT_GUIDANCE = 'There is no length limit. For a long document, send it in parts: '
  + 'give every call the same draft name and body type; a call without final: true only adds its body to that draft (nothing is '
  + 'written); the call with final: true adds its body and writes ONE file from all parts in order. Use empty blocks or an empty Markdown string to finalize without new content, '
  + 'using that call\'s path, format, template, title, header and footer.';
export const WRITE_DOCUMENT_DESCRIPTION = 'Write a local DOCX or PDF. Use either document.markdown for report-v1 or document.blocks for structured text. '
  + 'Use structured blocks for contracts, charts, signatures and workbook bindings. Markdown supports headings, paragraphs, nested lists and quotes, HTTP(S) links, pipe tables, emphasis, code and horizontal rules. '
  + DOCUMENT_PARAGRAPH_EXAMPLE + ' '
  + 'For one complete document omit draft; final may be omitted, true or false. '
  + 'document.title is optional and is rendered automatically as the first line; do not repeat it as a heading. '
  + 'If omitted, the first block when it is a level-1 heading becomes the title; otherwise there is no title paragraph and metadata uses the filename. '
  + 'Uses the same write permission, destination checks, approval and restore points as other file writes. '
  + WRITE_DOCUMENT_DRAFT_GUIDANCE + ' '
  + 'Optional source_bindings fills selected table cells from this agent’s transform_workbook result: block_index is zero-based, target row/column are one-based data cells (excluding headers). Data rows grow as needed within the existing header width. Only selected cells are source-bound; headers and other text remain model-authored. Source line endings normalize to LF and existing Hangul composition applies; changed cells are counted. In drafts, block indices refer to that call’s own blocks; omit bindings with an empty final call. DOCX selected cells are checked in the actual package; PDF output-cell checking is currently not performed. '
  + 'Charts support bar and line, ordered categories and series with one finite value per category. Set data_table: true for an exact-value table. Bind chart targets with kind: chart, series_index (zero-based, 0 for categories), role: values or categories, one field and one selected row per category. Values must round-trip to the same exact decimal; partial or unresolved source data is refused, never zero-filled. Bindings require Read. Verified source means a complete resolved source comparison for that scope only; it does not verify reader layout, source completeness outside the selection or supplied text. PDF chart output is not independently checked. '
  + 'No HTML, base64, macros, external assets or font paths. DOCX preserves valid Unicode; its receipt may warn that '
  + 'reader layout is unverified. PDF generation currently requires Windows system fonts. ' + PDF_FALLBACK_GUIDANCE + ' '
  + 'PDF supports en, zh-Hans, zh-Hant, ja, ko, es and fr, plus common LTR symbols and Greek/Cyrillic letters; missing fonts or unsupported '
  + 'layout return an explicit failure, never a silent format change. Report only the host receipt as saved; saving is '
  + 'not a reader-layout check. For cancellation wait for a new user request; '
  + 'for render-stop-unconfirmed the previous worker stop was not confirmed: no document was committed; the next request uses a fresh worker. Otherwise correct the stated input/font/target issue. '
  + 'effect-uncertain requires inspecting the destination before retrying.';
export const WRITE_DOCUMENT_PARAMETERS = { type: 'object', additionalProperties: false, properties: {
  schema_version: { type: 'integer', enum: [1] },
  source_bindings: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
    block_index: { type: 'integer', minimum: 0 }, target: { anyOf: [{ type: 'object', additionalProperties: false,
      properties: { row: { type: 'integer', minimum: 1 }, column: { type: 'integer', minimum: 1 } }, required: ['row', 'column'] }, DOCUMENT_CHART_TARGET_SCHEMA] },
    data_from: { type: 'object', additionalProperties: false, properties: { transformation_ref: { type: 'string' },
      fields: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string' } }, rows: { type: 'object', additionalProperties: false,
        properties: { first: { type: 'integer', minimum: 1 }, last: { type: 'integer', minimum: 1 } }, required: ['first', 'last'] },
    }, required: ['transformation_ref', 'fields'] },
  }, required: ['block_index', 'target', 'data_from'],
    if: { properties: { target: { properties: { kind: { const: 'chart' } }, required: ['kind'] } } },
    then: { properties: { data_from: { properties: { fields: { maxItems: 1 } } } } } } },
  path: { type: 'string', description: 'Output file path in the current file scope, relative or absolute, ending in .docx or .pdf to match format.' },
  format: { type: 'string', enum: ['docx', 'pdf'] }, template: { type: 'string', enum: ['contract-v1', 'report-v1'] },
  draft: { type: 'string', description: 'Optional draft name for building a long document in several calls.' },
  final: { type: 'boolean', description: 'With draft: true writes the file from every part of the draft.' },
  document: { type: 'object', additionalProperties: false, properties: {
    title: { ...text, description: 'Optional title, automatically rendered as the first line. Do not duplicate it in a heading. If omitted, a leading level-1 heading becomes the title.' }, subtitle: text, language: { type: 'string', description: 'Document language, e.g. en or zh-Hant; override on mixed-language runs.' },
    page: { type: 'string', enum: ['a4', 'letter'] }, header: text, footer: text,
    markdown: { type: 'string', description: MARKDOWN_BODY_INPUT_ISSUE },
    blocks: { type: 'array', items: { anyOf: [
      DOCUMENT_CHART_BLOCK_SCHEMA,
      block('heading', { level: { type: 'integer', enum: [1, 2, 3] }, content: inline }, ['level', 'content']),
      block('paragraph', { content: inline }, ['content']),
      block('clause', { label: text, content: inline }, ['label', 'content']),
      block('table', { headers: { type: 'array', minItems: 1, maxItems: 63, items: text },
        rows: { type: 'array', minItems: 1, items: { type: 'array', minItems: 1, maxItems: 63, items: text } } }, ['headers', 'rows']),
      block('page-break', {}, []),
      block('signature', { parties: { type: 'array', minItems: 1, items: {
        type: 'object', additionalProperties: false, properties: { label: text, name: text }, required: ['label'],
      } } }, ['parties']),
    ] } },
  } },
}, required: ['schema_version', 'path', 'format', 'template', 'document'] };
export const WRITE_DOCUMENT_SPEC = { type: 'function' as const, function: {
  name: WRITE_DOCUMENT_TOOL, description: WRITE_DOCUMENT_DESCRIPTION, parameters: WRITE_DOCUMENT_PARAMETERS,
} };
export const DOCUMENT_AUTHORING_GUIDANCE = 'For a requested Word/PDF deliverable use write_document when offered, '
  + 'not Markdown renamed as .docx/.pdf. Preserve requested language and content; for a long document use its draft '
  + 'parts rather than shortening or splitting the deliverable into several files. Only its host receipt establishes '
  + 'a saved file; quote the returned path and retain any reader-layout-unverified warning in your handoff '
  + 'and summaries. A saved document is not proof that Word/PDF reader layout was checked. Do not claim a DOCX page count. '
  + 'In any language, put currency signs before amounts ($, C$, £, €, ¥), omit trailing currency words, and keep scale units as needed ($1.2亿). '
  + 'For currencies sharing a sign, use distinct prefixes throughout (US$, C$, HK$, CN¥, JP¥). Name an ambiguous currency once in a title, header or note. '
  + 'Follow user formats, preserve quotes and legal amounts, and never infer an unstated currency. '
  + PDF_FALLBACK_GUIDANCE;

/** v0.9.99: the draft fields of a write_document call, read from model arguments only as a name and a flag. */
export interface DocumentDraftCall { name: string; final: boolean }

/** `undefined` is the one-call form; `'invalid'` is a draft field of the wrong shape. */
export function documentDraftCall(args: unknown, report?: (location: string, issue: string) => void): DocumentDraftCall | undefined | 'invalid' {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  const { draft, final } = args as Record<string, unknown>;
  const invalidDraft = draft !== undefined && (typeof draft !== 'string' || !draft.trim() || draft.length > 200 || /[\x00-\x1f\x7f]/.test(draft));
  const invalidFinal = final !== undefined && typeof final !== 'boolean';
  if (invalidDraft) report?.('draft', 'Use a nonempty name of at most 200 characters without control characters. Omit draft for one complete document.');
  if (invalidFinal) report?.('final', 'Use boolean true or false.');
  if (invalidDraft || invalidFinal) return 'invalid';
  if (draft === undefined) return undefined;
  return { name: draft, final: final === true };
}

/** A draft part adds blocks on this machine only: no file is written, so it is not an effect of the request. */
export function isDocumentDraftPart(args: unknown): boolean {
  const call = documentDraftCall(args);
  return typeof call === 'object' && !call.final;
}

/** The document request itself, without the draft fields, for the strict canonical validator. */
export function documentRequestFields(args: Record<string, unknown>): Record<string, unknown> {
  const { draft: _draft, final: _final, ...request } = args;
  return request;
}
