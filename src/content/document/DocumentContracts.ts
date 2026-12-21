/**
 * v0.9.99: no fixed whole-document ceiling (text, bytes, runs, blocks, cells, distinct characters, lines, pages,
 * output size, queue length or render time) refuses a document. What remains is correctness (structure, XML-safe
 * characters, path and authority), real layout or font failures, and real resource exhaustion, each reported as
 * itself. Word's own table limit of 63 columns is the one structural maximum, because Word cannot open more.
 */
import type { DocumentSourceBinding, DocumentDataFact, DocumentChartFact } from './DocumentDataBinding';
export const DOCX_MAX_TABLE_COLUMNS = 63;
export type DocumentFailureCode = 'invalid-input' | 'extension-mismatch' | 'unsupported-glyph' | 'unsupported-text-layout'
  | 'layout-unrepresentable' | 'cancelled' | 'worker-exit' | 'out-of-memory'
  | 'render-stop-unconfirmed' | 'permission-refused' | 'target-refused' | 'target-changed'
  | 'denied' | 'checkpoint-failed' | 'not-committed' | 'effect-uncertain' | 'font-resource-invalid'
  | 'document-language-required' | 'font-unavailable' | 'font-embedding-restricted' | 'font-discovery-limit'
  | 'font-budget' | 'font-resource-changed' | 'draft-not-found' | 'draft-storage-failed'
  // v0.9.101 (H2b): the save of a draft adopted from an earlier attempt, stopped by its source at the write boundary.
  | 'source-changed' | 'source-needs-access' | 'source-limit' | 'source-unreadable';
export const DOCUMENT_FAILURE_CODES: readonly DocumentFailureCode[] = ['invalid-input', 'extension-mismatch',
  'unsupported-glyph', 'unsupported-text-layout', 'layout-unrepresentable', 'cancelled', 'worker-exit', 'out-of-memory',
  'render-stop-unconfirmed', 'permission-refused', 'target-refused', 'target-changed', 'denied', 'checkpoint-failed',
  'not-committed', 'effect-uncertain', 'font-resource-invalid', 'document-language-required', 'font-unavailable',
  'font-embedding-restricted', 'font-discovery-limit', 'font-budget', 'font-resource-changed', 'draft-not-found',
  'draft-storage-failed', 'source-changed', 'source-needs-access', 'source-limit',
  'source-unreadable'];
export class DocumentFailure extends Error {
  constructor(public readonly code: DocumentFailureCode, public readonly blockIndex?: number) {
    super(`Document generation refused: ${code}.`);
    this.name = 'DocumentFailure';
  }
}
export class DocumentInputFailure extends DocumentFailure {
  constructor(public readonly location: string, public readonly issue: string, code: DocumentFailureCode = 'invalid-input', blockIndex?: number) {
    super(code, blockIndex);
  }
}
export interface DocumentInputIssue { location: string; issue: string }
export class DocumentInputIssues extends DocumentInputFailure {
  constructor(first: DocumentInputFailure, public readonly issues: readonly DocumentInputIssue[], public readonly omittedIssues: number) {
    super(first.location, first.issue, first.code, first.blockIndex);
  }
}
export interface DocumentRun {
  text: string; bold: boolean; language: string;
  italic?: true; code?: true; href?: string;
}
export type DocumentText = DocumentRun[];
export interface DocumentIndent {
  quotes: number;
  listDepth: number;
  listOffset?: number;
  marker?: { id: number; start: number; number?: number; gutter: number };
}
export type DocumentAlignment = 'left' | 'center' | 'right';
// Per-chart bound before allocating point objects or ZIP members.
export const DOCUMENT_CHART_MAX_POINTS = 10_000;
export function validateChartPointBound(categories: number, series: number, location: string, blockIndex: number) {
  if (categories * series > DOCUMENT_CHART_MAX_POINTS)
    throw new DocumentInputFailure(location, 'Supply at most 10000 category x series points per chart.', 'invalid-input', blockIndex);
}
/** Private renderer-only metadata; validation never accepts this symbol from model or drafts. */
export const DOCUMENT_CHART_SOURCE_FACTS = Symbol('document-chart-source-facts');
export interface DocumentChart {
  type: 'chart'; kind: 'bar' | 'line'; title: DocumentText; categories: DocumentText[];
  series: Array<{ label: DocumentText; values: number[] }>;
  [DOCUMENT_CHART_SOURCE_FACTS]?: readonly DocumentChartFact[];
  x_label?: DocumentText; y_label?: DocumentText; source_note?: DocumentText; data_table?: boolean;
}
export function documentChartTexts(chart: DocumentChart): Array<{ field: string; text: DocumentText }> {
  return [{ field: 'title', text: chart.title },
    ...chart.categories.map((text, index) => ({ field: `categories[${index}]`, text })),
    ...chart.series.map((series, index) => ({ field: `series[${index}].label`, text: series.label })),
    ...(['x_label', 'y_label', 'source_note'] as const).flatMap(field => chart[field] ? [{ field, text: chart[field]! }] : [])];
}
export type DocumentBlock =
  | DocumentChart
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; content: DocumentText; indent?: DocumentIndent }
  | { type: 'paragraph'; content: DocumentText; indent?: DocumentIndent }
  | { type: 'rule'; indent?: DocumentIndent }
  | { type: 'clause'; label: DocumentText; content: DocumentText }
  | { type: 'table'; headers: DocumentText[]; rows: DocumentText[][]; alignments?: DocumentAlignment[]; indent?: DocumentIndent }
  | { type: 'page-break' }
  | { type: 'signature'; parties: Array<{ label: DocumentText; name?: DocumentText }> };
export interface CanonicalDocument {
  title?: DocumentText; subtitle?: DocumentText; language: string; page: 'a4' | 'letter';
  header?: DocumentText; footer?: DocumentText; blocks: DocumentBlock[];
  markdownBody?: true;
  /** Raw input is retained only while validating or assembling draft parts. */
  markdown?: string;
}
export interface CanonicalDocumentRequest {
  schema_version: 1; path: string; format: 'docx' | 'pdf'; template: 'contract-v1' | 'report-v1';
  document: CanonicalDocument;
  source_bindings?: DocumentSourceBinding[];
}
export interface DocumentRenderStats {
  format: 'docx' | 'pdf'; template: 'contract-v1' | 'report-v1'; blocks: number; headings: number; clauses: number;
  tables: number; charts?: number; pages?: number; rendererRevision: 2; fontManifestDigest: string;
  dataBindings?: DocumentDataFact[];
}
export const documentPlainText = (runs: readonly DocumentRun[]): string => runs.map(run => run.text).join('');
export function documentTexts(document: CanonicalDocument): DocumentText[] {
  const texts = [document.title ?? [], ...(document.subtitle ? [document.subtitle] : []),
    ...(document.header ? [document.header] : []), ...(document.footer ? [document.footer] : [])];
  for (const block of document.blocks) {
    if (block.type === 'heading' || block.type === 'paragraph') texts.push(block.content);
    if (block.type === 'clause') texts.push(block.label, block.content);
    if (block.type === 'table') texts.push(...block.headers, ...block.rows.flat());
    if (block.type === 'chart') for (const field of documentChartTexts(block)) texts.push(field.text);
    if (block.type === 'signature') for (const party of block.parties) texts.push(party.label, ...(party.name ? [party.name] : []));
  }
  return texts;
}
