import { readWorkbookBinding, workbookBindingBounds, workbookSuppliedValueMatches, validateWorkbookDataSelection,
  type WorkbookBindingInput, type WorkbookDataSelection, type WorkbookBoundCell } from '../WorkbookBinding';
import { DocumentFailure, DocumentInputFailure, DOCUMENT_CHART_SOURCE_FACTS, documentPlainText, type CanonicalDocumentRequest, type DocumentBlock, type DocumentChart, type DocumentText } from './DocumentContracts';
import { canonicalDocumentTextContent } from './DocumentTextContent';
import { WorkbookExactNumber } from '../WorkbookExactNumber';
import { DocumentDataFailure } from './DocumentDataFailure';

/** Block indices are zero-based; target data rows/columns are one-based. Headers/unselected cells stay model-authored. */
export type DocumentChartTarget = { kind: 'chart'; series_index: number; role: 'values' | 'categories' };
export type DocumentTableTarget = { row: number; column: number; kind?: never };
export interface DocumentSourceBinding {
  block_index: number;
  target: DocumentTableTarget | DocumentChartTarget;
  data_from: WorkbookDataSelection;
}
interface DocumentDataFactBase {
  binding: number; block_index: number;
  transformation_ref: string; selection: WorkbookDataSelection;
  sources: Array<{ snapshot_ref: string; sha256: string }>;
  rows: number; cells: number; unresolved_cells: number; structural_cells: number; normalized_cells: number; partial: boolean;
  supplied: { cells: number; differences: number };
  output?: { status: 'passed' | 'failed' | 'not-performed'; compared_cells: number; differences: number; package_sha256: string; text_comparison: 'document-canonical-text' | 'document-chart-cache-workbook' | 'document-chart-vector' };
}
export type DocumentTableFact = DocumentDataFactBase & { table: number; chart?: never; target: DocumentTableTarget };
export type DocumentChartFact = DocumentDataFactBase & { chart: number; table?: never; target: DocumentChartTarget };
export type DocumentDataFact = DocumentTableFact | DocumentChartFact;
export type DocumentBindingExpectation = { fact: DocumentTableFact; rows: string[][]; vector?: never }
  | { fact: DocumentChartFact; vector: Array<string | number>; rows?: never };
export function documentBindingChartOrdinal(blocks: DocumentBlock[], index: number): number {
  return blocks.slice(0, index + 1).filter(block => block.type === 'chart').length;
}
export type SourceBoundDocumentRequest = CanonicalDocumentRequest & { source_bindings?: DocumentSourceBinding[] };
const positive = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0;
const closed = (value: unknown, keys: string[]): value is Record<string, any> => !!value && typeof value === 'object'
  && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))
  && Object.keys(value).every(key => keys.includes(key));
export function validateDocumentSourceBindings(input: unknown, blocks: readonly (DocumentBlock | undefined)[],
  report = (error: DocumentInputFailure): void => { throw error; }, blocksUnavailable = false): DocumentSourceBinding[] {
  if (!Array.isArray(input)) { report(new DocumentInputFailure('source_bindings', 'Expected an array.')); return []; }
  const result: DocumentSourceBinding[] = []; const seen = new Set<string>();
  const validate = (value: Record<string, any>, path: string, selection: WorkbookDataSelection | undefined): DocumentSourceBinding | undefined => {
    const fail = (suffix: string, issue: string): never => { throw new DocumentInputFailure(path + suffix, issue); };
    const block = Number.isSafeInteger(value.block_index) && value.block_index >= 0 ? blocks[value.block_index] : undefined;
    if (!block && (blocksUnavailable || Number.isSafeInteger(value.block_index) && value.block_index >= 0 && value.block_index < blocks.length)) return undefined;
    const target = value.target; let canonical: DocumentSourceBinding['target'];
    if (target?.kind === 'chart' || block?.type === 'chart') {
      if (!block || block.type !== 'chart' || !closed(target, ['kind', 'series_index', 'role']) || target.kind !== 'chart'
        || !Number.isSafeInteger(target.series_index) || target.series_index < 0 || target.series_index >= block.series.length
        || !['values', 'categories'].includes(target.role) || (target.role === 'categories' && target.series_index !== 0))
        fail('.target', 'Select an existing chart series or shared categories with series_index: 0.');
      canonical = { kind: 'chart', series_index: target.series_index, role: target.role };
      const key = [value.block_index, target.role, target.series_index].join('/');
      if (seen.has(key)) fail('.target', 'Chart targets must not overlap.');
      seen.add(key);
    } else {
      if (!block || block.type !== 'table' || !closed(target, ['row', 'column']) || !positive(target.row) || !positive(target.column))
        fail('.target', 'Select a table data cell.');
      canonical = { row: target.row, column: target.column };
    }
    if (!selection) return undefined;
    if (canonical.kind === 'chart') {
      if (selection.fields.length !== 1 || typeof selection.fields[0] !== 'string'
        || (selection.rows && selection.rows.last - selection.rows.first + 1 !== (block as DocumentChart).categories.length))
        fail('.data_from', 'Select one field and exactly one row per category.');
    } else if (canonical.column + selection.fields.length - 1 > (block as Extract<DocumentBlock, { type: 'table' }>).headers.length)
      fail('.target', 'Select cells inside the table header width.');
    return { block_index: value.block_index, target: canonical, data_from: selection };
  };
  for (const [i, value] of input.entries()) {
    const path = 'source_bindings[' + i + ']';
    if (!closed(value, ['block_index', 'target', 'data_from'])) { report(new DocumentInputFailure(path, 'Expected a source binding.')); continue; }
    let selection: WorkbookDataSelection | undefined;
    try { selection = validateWorkbookDataSelection(value.data_from); } catch { /* Report after the target diagnosis. */ }
    try {
      const binding = validate(value, path, selection);
      if (binding) result.push(binding);
    } catch (error) {
      if (!(error instanceof DocumentInputFailure)) throw error;
      report(error);
    }
    if (!selection) report(new DocumentInputFailure(path + '.data_from', 'Select available transformation fields and rows.'));
  }
  return result;
}
export function documentDataRefs(request: SourceBoundDocumentRequest): string[] {
  return [...new Set((request.source_bindings ?? []).map(binding => binding.data_from.transformation_ref))];
}
/** Actual target table ordinal includes the fixed signature tables in word/document.xml. */
export function documentBindingTableOrdinal(blocks: DocumentBlock[], index: number): number {
  let count = 0;
  for (let at = 0; at <= index; at++) {
    const block = blocks[at]; if (block.type === 'table') count++;
    else if (block.type === 'chart' && block.data_table === true) count++;
    else if (block.type === 'signature') count += Math.ceil(block.parties.length / 2);
  }
  return count;
}
export function documentBindingTargets(request: SourceBoundDocumentRequest, inputs: readonly WorkbookBindingInput[]) {
  const targets: Array<{ block: number; firstRow: number; lastRow: number; firstColumn: number; lastColumn: number }> = [];
  for (const [index, binding] of (request.source_bindings ?? []).entries()) {
    const block = request.document.blocks[binding.block_index]; const input = inputs.find(input => input.transformationRef === binding.data_from.transformation_ref);
    if (binding.target.kind === 'chart') {
      if (!input) throw new DocumentDataFailure('selection', index, 'data_from');
      if (block?.type !== 'chart') throw new DocumentDataFailure('selection', index, 'target');
      try {
        const { first, last } = workbookBindingBounds(input, binding.data_from);
        if (last - first + 1 !== block.categories.length) throw new Error('count');
      } catch { throw new DocumentDataFailure('selection', index, 'data_from'); }
      continue;
    }
    if (!block || block.type !== 'table' || !input) throw new DocumentDataFailure('selection');
    let first: number; let last: number;
    try { ({ first, last } = workbookBindingBounds(input, binding.data_from)); } catch { throw new DocumentDataFailure('selection'); }
    const target = { block: binding.block_index, firstRow: binding.target.row, lastRow: binding.target.row + Math.max(0, last - first + 1) - 1,
      firstColumn: binding.target.column, lastColumn: binding.target.column + binding.data_from.fields.length - 1 };
    if (target.lastColumn > block.headers.length || !Number.isSafeInteger(target.lastRow)) throw new DocumentDataFailure('selection');
    if (target.lastRow >= target.firstRow && targets.some(before => before.block === target.block
      && before.firstRow <= target.lastRow && target.firstRow <= before.lastRow && before.firstColumn <= target.lastColumn && target.firstColumn <= before.lastColumn)) throw new DocumentDataFailure('selection');
    if (target.lastRow >= target.firstRow) targets.push(target);
  }
}
/** Fixed worker operation. No model value becomes a claimed source value; unrelated model text remains untouched. */
export function bindDocumentData(request: SourceBoundDocumentRequest, inputs: readonly WorkbookBindingInput[], progress: () => void = () => {}) {
  if (!request.source_bindings?.length) return { request, expectations: [] as DocumentBindingExpectation[] };
  documentBindingTargets(request, inputs);
  const document = structuredClone(request.document); const expectations: DocumentBindingExpectation[] = [];
  for (const [index, binding] of (request.source_bindings ?? []).entries()) {
    if (binding.target.kind === 'chart') {
      const block = document.blocks[binding.block_index] as DocumentChart;
      const input = inputs.find(input => input.transformationRef === binding.data_from.transformation_ref)!;
      const fact: DocumentChartFact = { binding: index, block_index: binding.block_index, chart: documentBindingChartOrdinal(document.blocks, binding.block_index),
        target: binding.target, transformation_ref: input.transformationRef, selection: binding.data_from, sources: bindingSources(input),
        rows: 0, cells: 0, unresolved_cells: 0, structural_cells: 0, normalized_cells: 0, partial: false, supplied: { cells: 0, differences: 0 } };
      if (input.manifest.table.partial || !fact.sources.length) throw new DocumentDataFailure('source-chart-partial', index);
      const vector: Array<string | number> = [];
      for (const row of readWorkbookBinding(input, binding.data_from, progress)) {
        for (let repeat = 0; repeat < row.repeat; repeat++) {
          progress(); const cell = row.cells[0]; const at = vector.length;
          if (cell.state !== 'known') throw new DocumentDataFailure('source-chart-partial', index);
          if (binding.target.role === 'values') {
            if (cell.value.kind !== 'number') throw new DocumentDataFailure('source-chart-unrepresentable', index);
            const exact = new WorkbookExactNumber(BigInt(cell.value.exact.numerator), BigInt(cell.value.exact.denominator));
            const value = exact.chartNumber().value;
            if (value === null || WorkbookExactNumber.parse(String(value)).compare(exact) !== 0)
              throw new DocumentDataFailure('source-chart-unrepresentable', index);
            const series = block.series[binding.target.series_index];
            if (series.values[at] !== value) fact.supplied.differences++;
            series.values[at] = value; vector.push(value);
          } else {
            let content: string;
            try {
              content = canonicalDocumentTextContent(cell.text);
              if (/[\u0085\u2028\u2029]/u.test(content) || !/[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}]/u.test(content)) throw new Error('chart text');
            } catch { throw new DocumentDataFailure('source-text-unrepresentable', index); }
            const before = block.categories[at];
            if (content !== cell.text) fact.normalized_cells++;
            if (documentPlainText(before) !== content) {
              fact.supplied.differences++; block.categories[at] = [{ ...before[0], text: content }];
            }
            vector.push(content);
          }
        }
      }
      if (vector.length !== block.categories.length) throw new DocumentDataFailure('source-chart-partial', index);
      fact.rows = fact.cells = fact.supplied.cells = vector.length;
      expectations.push({ fact, vector });
      block[DOCUMENT_CHART_SOURCE_FACTS] = [...(block[DOCUMENT_CHART_SOURCE_FACTS] ?? []), fact];
      continue;
    }
    const block = document.blocks[binding.block_index] as Extract<DocumentBlock, { type: 'table' }>;
    const suppliedBlock = request.document.blocks[binding.block_index] as Extract<DocumentBlock, { type: 'table' }>;
    const input = inputs.find(input => input.transformationRef === binding.data_from.transformation_ref)!;
    const fact: DocumentTableFact = { binding: index, block_index: binding.block_index, table: documentBindingTableOrdinal(document.blocks, binding.block_index), target: binding.target,
      transformation_ref: input.transformationRef, selection: binding.data_from, sources: bindingSources(input), rows: 0, cells: 0, unresolved_cells: 0, structural_cells: 0, normalized_cells: 0,
      partial: input.manifest.table.partial === true, supplied: { cells: 0, differences: 0 } };
    const rows: string[][] = []; let targetRow = binding.target.row - 1;
    for (const row of readWorkbookBinding(input, binding.data_from, progress)) {
      for (let repeat = 0; repeat < row.repeat; repeat++, targetRow++) {
        progress();
        while (block.rows.length <= targetRow) {
          progress(); block.rows.push(Array.from({ length: block.headers.length }, (): DocumentText => [{ text: '', bold: false, language: document.language }]));
        }
        const text: string[] = [];
        for (let column = 0; column < row.cells.length; column++) {
          const at = binding.target.column - 1 + column; const before = suppliedBlock.rows[targetRow]?.[at]; const cell: WorkbookBoundCell = row.cells[column];
          if (before) { fact.supplied.cells++; if (!workbookSuppliedValueMatches(documentPlainText(before), cell)) fact.supplied.differences++; }
          const style = before?.[0] ?? { bold: false, language: document.language };
          let content: string;
          try { content = canonicalDocumentTextContent(cell.text.replace(/\r\n?/g, '\n'), true); } catch (error) {
            if (error instanceof DocumentFailure && error.code === 'invalid-input') throw new DocumentDataFailure('source-text-unrepresentable');
            throw error;
          }
          if (content !== cell.text) fact.normalized_cells++;
          block.rows[targetRow][at] = [{ text: content, bold: style.bold, language: style.language }];
          text.push(content); fact.cells++;
          if (cell.state === 'unresolved') fact.unresolved_cells++; else if (cell.state === 'structural') fact.structural_cells++;
        }
        rows.push(text); fact.rows++;
      }
    }
    expectations.push({ fact, rows });
  }
  return { request: { ...request, document }, expectations };
}

function bindingSources(input: WorkbookBindingInput): DocumentDataFact['sources'] {
  const sources: DocumentDataFact['sources'] = [];
  for (const source of input.manifest.source_reads) {
    const record = source as { snapshot_ref?: unknown; source_sha256?: unknown };
    if (typeof record.snapshot_ref === 'string' && typeof record.source_sha256 === 'string'
      && !sources.some(source => source.snapshot_ref === record.snapshot_ref)) sources.push({ snapshot_ref: record.snapshot_ref, sha256: record.source_sha256 });
  }
  return sources;
}
