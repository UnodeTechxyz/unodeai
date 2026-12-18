import type { CanonicalDocument, DocumentFailureCode, DocumentRenderStats } from './DocumentContracts';
import { DocumentInputFailure, DocumentInputIssues, type DocumentInputIssue } from './DocumentContracts';
import { DOCUMENT_PARAGRAPH_EXAMPLE } from './DocumentTool';
import { DOCUMENT_LAYOUT_POLICY, parseDocumentLayoutWarnings, type documentLayoutWarnings } from './DocumentLayoutAdmission';
import { parseDocumentDataFacts } from './DocumentDataFacts';
import { documentChartText } from './DocumentChartText';

/** A host fact: never accepted in model arguments and never inferred from success prose. */
export interface DocumentReceiptV1 extends DocumentRenderStats {
  kind: 'document-written'; version: 1; path: string; bytes: number; sha256: string;
  effect: 'created' | 'replaced' | 'unchanged'; restorePointId?: string;
  layoutAdmissionPolicy: typeof DOCUMENT_LAYOUT_POLICY;
  layoutWarnings: ReturnType<typeof documentLayoutWarnings>;
}
export type DocumentWriteFact =
  | { code: 'written'; receipt: DocumentReceiptV1 }
  | { code: DocumentFailureCode; stage: 'input' | 'render' | 'commit'; targetEffect: 'none' | 'uncertain'; blockIndex?: number;
    issues?: readonly DocumentInputIssue[]; omittedIssues?: number };

export function documentInputReceipt(error: DocumentInputFailure): { text: string; issues: readonly DocumentInputIssue[]; omittedIssues?: number } {
  const issues = error instanceof DocumentInputIssues ? error.issues : [{ location: error.location, issue: error.issue }];
  const omitted = error instanceof DocumentInputIssues ? error.omittedIssues : 0;
  const text = [`Document not written: ${error.code} at ${issues[0].location}. ${issues[0].issue}`,
    ...issues.slice(1).map(({ location, issue }) => `${location}: ${issue}`),
    ...(omitted ? [`${omitted} more input issue(s) omitted.`] : []), DOCUMENT_PARAGRAPH_EXAMPLE].join('\n');
  return { text, issues, ...(omitted ? { omittedIssues: omitted } : {}) };
}

export const DOCUMENT_LAYOUT_WARNING_TEXT = 'File written; reader layout for these characters has not been verified. Open the file and check it.';

/** Closed metadata projection for persisted host receipts; never reconstruct a receipt from prose/arguments. */
export function parseDocumentReceipt(raw: unknown): DocumentReceiptV1 | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, any>;
  // v0.9.99: no document-size ceiling here either; a receipt for a long document reloads like any other.
  const count = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0;
  if (r.kind !== 'document-written' || r.version !== 1 || !['docx', 'pdf'].includes(r.format)
    || !['contract-v1', 'report-v1'].includes(r.template) || typeof r.path !== 'string' || r.path.length > 1024
    || !r.path || /[\\:\x00-\x1f]/.test(r.path) || r.path.split('/').some((p: string) => !p || p === '..' || p === '.')
    || !count(r.bytes) || r.bytes === 0 || !/^[a-f0-9]{64}$/.test(r.sha256)
    || !['created', 'replaced', 'unchanged'].includes(r.effect) || r.rendererRevision !== 2
    || !/^[a-f0-9]{64}$/.test(r.fontManifestDigest) || r.layoutAdmissionPolicy !== DOCUMENT_LAYOUT_POLICY
    || !['blocks', 'headings', 'clauses', 'tables'].every(key => count(r[key]))
    || (r.charts !== undefined && (!count(r.charts) || r.charts < 1))
    || (r.format === 'pdf' ? !count(r.pages) || r.pages === 0 : r.pages !== undefined)
    || r.restorePointId !== undefined && (typeof r.restorePointId !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(r.restorePointId))
    || !Array.isArray(r.layoutWarnings) || r.layoutWarnings.length > 1) return undefined;
  const warnings = parseDocumentLayoutWarnings(r.layoutWarnings, r.format); if (!warnings) return undefined;
  const dataBindings = r.dataBindings === undefined ? undefined : parseDocumentDataFacts(r.dataBindings, r.sha256, r.format);
  if (r.dataBindings !== undefined && (!dataBindings || dataBindings.some(fact => fact.chart !== undefined && (!r.charts || fact.chart > r.charts || fact.block_index >= r.blocks)))) return undefined;
  return { kind: 'document-written', version: 1, path: r.path, format: r.format, template: r.template, bytes: r.bytes,
    sha256: r.sha256, effect: r.effect, blocks: r.blocks, headings: r.headings, clauses: r.clauses, tables: r.tables,
    ...(r.charts !== undefined ? { charts: r.charts } : {}),
    ...(r.format === 'pdf' ? { pages: r.pages } : {}), ...(r.restorePointId ? { restorePointId: r.restorePointId } : {}),
    rendererRevision: 2, fontManifestDigest: r.fontManifestDigest, layoutAdmissionPolicy: DOCUMENT_LAYOUT_POLICY, layoutWarnings: warnings,
    ...(dataBindings?.length ? { dataBindings } : {}) };
}
/**
 * v0.9.102 (field fix 4): `physicalPath` is the absolute path the host wrote. The receipt names it, because a relative
 * path is resolved against the agent's working folder, which may not be the folder the task meant.
 */
export function documentReceiptText(receipt: DocumentReceiptV1, physicalPath?: string, document?: CanonicalDocument): string {
  const scopes = (receipt.dataBindings ?? []).flatMap(fact => fact.chart === undefined ? [] :
    ['chart ' + fact.chart + ' ' + (fact.target.role === 'categories' ? 'categories' : 'series ' + (fact.target.series_index + 1) + ' values')]);
  const chartSummary = receipt.charts ? [scopes.length ? 'Verified source: ' + scopes.join(', ') + '; other content supplied' : 'Chart data: supplied'] : [];
  if (receipt.charts && document) {
    const charts = document.blocks.filter(block => block.type === 'chart');
    const catalog = documentChartText(document.language);
    const boundScopes = new Map<number, number>();
    for (const fact of receipt.dataBindings ?? []) {
      if (fact.chart !== undefined) boundScopes.set(fact.chart, (boundScopes.get(fact.chart) ?? 0) + 1);
    }
    const mixed = charts.some((chart, index) => boundScopes.has(index + 1) && boundScopes.get(index + 1)! <= chart.series.length);
    const labels = [
      ...(charts.some(chart => chart.source_note) ? [catalog.sourceNote] : []),
      ...(boundScopes.size < charts.length ? [catalog.dataSupplied] : []),
      ...(boundScopes.size ? [catalog.categories, catalog.seriesValues('{n}'), catalog.verifiedSource] : []),
      ...(mixed ? [catalog.supplied] : []),
    ];
    const table = charts.some(chart => chart.data_table)
      ? ` Table header: "${catalog.category}". Long-table-only headers: "${catalog.categoryNumber}", "${catalog.seriesNumber}", "${catalog.series}", "${catalog.value}".`
      : '';
    chartSummary.push(`Generated chart text (${catalog.language}). Caption labels: ${labels.map(label => `"${label}"`).join(', ')}.${table}`);
  }
  return [`Document written: ${receipt.path}`, ...chartSummary, ...(physicalPath ? [`Full path written: ${physicalPath}`] : []),
    `Format: ${receipt.format}; template: ${receipt.template}`,
    `Size: ${receipt.bytes} bytes; SHA-256: ${receipt.sha256}`, `Effect: ${receipt.effect}`,
    `Blocks: ${receipt.blocks}; headings: ${receipt.headings}; clauses: ${receipt.clauses}; tables: ${receipt.tables}`,
    ...(receipt.format === 'pdf' ? [`Pages: ${receipt.pages}`] : []),
    ...(receipt.format === 'pdf' && (receipt.charts ?? 0) >= 1 ? ['Chart output check in the PDF was not performed.'] : []),
    ...(receipt.restorePointId ? [`Restore point: ${receipt.restorePointId}`] : []),
    ...(receipt.layoutWarnings.length ? [DOCUMENT_LAYOUT_WARNING_TEXT] : []),
    ...(receipt.dataBindings?.length ? [`Source-bound cells: ${receipt.dataBindings.reduce((sum, fact) => sum + fact.cells, 0)}; output checks passed: ${receipt.dataBindings.filter(fact => fact.output?.status === 'passed').length}; failed: ${receipt.dataBindings.filter(fact => fact.output?.status === 'failed').length}; not performed: ${receipt.dataBindings.filter(fact => fact.output?.status === 'not-performed').length}.`,
      `Supplied-value differences corrected: ${receipt.dataBindings.reduce((sum, fact) => sum + fact.supplied.differences, 0)}; unresolved/structural cells: ${receipt.dataBindings.reduce((sum, fact) => sum + fact.unresolved_cells + fact.structural_cells, 0)}; normalized cells: ${receipt.dataBindings.reduce((sum, fact) => sum + fact.normalized_cells, 0)}; partial selections: ${receipt.dataBindings.filter(fact => fact.partial).length}.`,
      'Only selected cells are source-bound; headers and other text remain model-authored. Cell checks do not prove visual review or source completeness.'] : []),
    ...(receipt.dataBindings ?? []).flatMap(fact => fact.chart === undefined ? [] : [
      'Chart ' + fact.chart + ' ' + (fact.target.role === 'categories' ? 'categories' : 'series ' + (fact.target.series_index + 1) + ' values')
      + ': Verified source: ' + fact.transformation_ref + '; ' + fact.selection.fields[0] + '; ' + fact.rows + ' rows; '
      + fact.supplied.differences + ' supplied differences corrected; output check ' + fact.output?.status + '. Other scopes are supplied unless separately bound.']),
    'Saving a document is not a reader-layout check.'].join('\n');
}
