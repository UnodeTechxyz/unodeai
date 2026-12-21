import { parse } from 'node:path';
import { DOCX_MAX_TABLE_COLUMNS, DocumentFailure, DocumentInputFailure, DocumentInputIssues, validateChartPointBound, documentPlainText,
  type CanonicalDocumentRequest, type DocumentBlock, type DocumentFailureCode, type DocumentInputIssue, type DocumentText } from './DocumentContracts';
import { canonicalDocumentLanguage } from './DocumentLanguage';
import { validateDocumentSourceBindings } from './DocumentDataBinding';
import { canonicalDocumentTextContent } from './DocumentTextContent';
import { parseDocumentMarkdown } from './DocumentMarkdown';
import { isDocumentLink, markdownLocation } from './DocumentMarkdownSource';
import { MARKDOWN_BODY_INPUT_ISSUE } from './DocumentTool';
import { tableBodyWidth } from './DocumentTableLayout';

const MAX_DISPLAYED_ISSUES = 20;
const BLOCK_FIELDS = {
  heading: ['level', 'content'], paragraph: ['content'], clause: ['label', 'content'], 'page-break': [],
  table: ['headers', 'rows'], signature: ['parties'], chart: ['kind', 'title', 'categories', 'series', 'x_label', 'y_label', 'source_note', 'data_table'],
  rule: [],
};
const blockType = (type: unknown): type is keyof typeof BLOCK_FIELDS => typeof type === 'string' && Object.hasOwn(BLOCK_FIELDS, type);

class InputIssues {
  private readonly issues: DocumentInputIssue[] = [];
  private first?: DocumentInputFailure;
  count = 0;

  add(location: string, issue: string, code: DocumentFailureCode = 'invalid-input', blockIndex?: number): void {
    this.first ??= new DocumentInputFailure(location, issue, code, blockIndex);
    this.count++;
    if (this.issues.length < MAX_DISPLAYED_ISSUES) this.issues.push({ location, issue });
  }

  check<T>(location: string, work: () => T, blockIndex?: number): T | undefined {
    try { return work(); }
    catch (error) {
      if (!(error instanceof DocumentFailure)) throw error;
      if (error instanceof DocumentInputFailure) {
        this.add([location, error.location].filter(Boolean).join('.'), error.issue, error.code, blockIndex ?? error.blockIndex);
      } else {
        this.add(location, 'Use the documented fields and value types at this location.', error.code, blockIndex ?? error.blockIndex);
      }
      return undefined;
    }
  }

  object(value: unknown, location: string, blockIndex?: number): Record<string, unknown> | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
      this.add(location, 'Expected an object with the documented fields.', 'invalid-input', blockIndex);
      return undefined;
    }
    return value as Record<string, unknown>;
  }

  fields(value: Record<string, unknown>, location: string, keys: readonly string[], blockIndex?: number): void {
    for (const key of Object.keys(value)) {
      if (keys.includes(key)) continue;
      const field = /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && key.length <= 64 ? location + '.' + key
        : location + '[' + JSON.stringify(key.slice(0, 64)) + (key.length > 64 ? '…' : '') + ']';
      this.add(field, 'Unexpected field. Allowed: ' + keys.join(', ') + '.'
        + (key === 'href' ? ' Include the URL as plain text to preserve its address.' : ''), 'invalid-input', blockIndex);
    }
  }

  array(value: unknown, min: number, location: string, blockIndex?: number, guidance = ''): unknown[] | undefined {
    if (Array.isArray(value) && value.length >= min) return value;
    this.add(location, 'Expected an array with at least ' + min + ' item(s).' + guidance, 'invalid-input', blockIndex);
    return undefined;
  }

  finish(): void {
    if (this.first) throw new DocumentInputIssues(this.first, this.issues, this.count - this.issues.length);
  }
}

/** Check one input or draft part before rendering. Draft boundaries are checked after assembly. */
export function validateDocumentRequest(value: unknown, options: { part?: boolean; finalizeTitle?: boolean; canonical?: boolean;
  initialIssues?: readonly DocumentInputIssue[] } = {}): CanonicalDocumentRequest {
  let json: string | undefined;
  try { json = JSON.stringify(value); } catch { throw new DocumentFailure('invalid-input'); }
  if (!json) throw new DocumentFailure('invalid-input');
  const problems = new InputIssues();
  for (const { location, issue } of options.initialIssues ?? []) problems.add(location, issue);
  const raw = problems.object(value, 'request');
  if (!raw) {
    problems.finish();
    throw new DocumentFailure('invalid-input');
  }
  problems.fields(raw, 'request', ['schema_version', 'path', 'format', 'template', 'document', 'source_bindings']);
  if (raw.schema_version !== 1) problems.add('schema_version', 'Use schema_version:1.');
  const format = raw.format === 'docx' || raw.format === 'pdf' ? raw.format : undefined;
  if (!format) problems.add('format', 'Use docx or pdf.');
  if (raw.template !== 'contract-v1' && raw.template !== 'report-v1') problems.add('template', 'Use contract-v1 or report-v1.');
  // Path authority belongs to the shared writer, including absolute or parent-relative paths.
  const path = raw.path;
  if (typeof path !== 'string' || !path.trim() || /[\x00-\x1f]/.test(path)
    || (/^[a-z][a-z0-9+.-]*:\/\//i.test(path) && !/^[a-z]:[\\/]/i.test(path))) {
    problems.add('path', 'Supply a nonempty file path without a URL or control characters.');
  } else if (format && !path.toLowerCase().endsWith('.' + format)) {
    problems.add('path', 'The filename extension must match format.', 'extension-mismatch');
  }

  const doc = problems.object(raw.document, 'document');
  const markdown = doc && Object.hasOwn(doc, 'markdown');
  const rich = options.canonical && doc?.markdownBody === true;
  if (doc) problems.fields(doc, 'document', ['title', 'subtitle', 'language', 'page', 'header', 'footer', 'blocks',
    ...(options.canonical ? ['markdownBody'] : ['markdown'])]);
  if (markdown && (Object.hasOwn(doc!, 'blocks') || typeof doc!.markdown !== 'string'
    || raw.template !== 'report-v1' || raw.source_bindings !== undefined)) {
    problems.add('document.markdown', MARKDOWN_BODY_INPUT_ISSUE);
  }
  const language = doc?.language === undefined ? 'und' : problems.check('document.language', () => canonicalDocumentLanguage(doc.language)) ?? 'und';
  if (doc?.page !== undefined && doc.page !== 'a4' && doc.page !== 'letter') problems.add('document.page', 'Use a4 or letter.');

  const text = (value: unknown, location: string, blockIndex?: number, options: { multiline?: boolean; inline?: boolean } = {}): DocumentText => {
    if (typeof value === 'string' && !options.inline) {
      const content = problems.check(location, () => canonicalDocumentTextContent(value, options.multiline === true), blockIndex);
      return content === undefined ? [] : [{ text: content, bold: false, language }];
    }
    const parts = problems.array(value, rich ? 0 : 1, location, blockIndex,
      ' Text content in a block uses an array of {text:"..."} runs.');
    const runs: DocumentText = [];
    for (const [index, part] of (parts ?? []).entries()) {
      const field = location + '[' + index + ']';
      const run = problems.object(part, field, blockIndex);
      if (!run) continue;
      problems.fields(run, field, ['text', 'bold', 'language', ...(rich ? ['italic', 'code', 'href'] : [])], blockIndex);
      const content = problems.check(field + '.text', () => {
        if (typeof run.text !== 'string') throw new DocumentInputFailure('', 'Each text run needs a string text field.');
        return canonicalDocumentTextContent(run.text, options.multiline === true || !!rich, !!rich);
      }, blockIndex);
      if (run.bold !== undefined && typeof run.bold !== 'boolean') problems.add(field + '.bold', 'Use boolean true or false.', 'invalid-input', blockIndex);
      const runLanguage = run.language === undefined ? language
        : problems.check(field + '.language', () => canonicalDocumentLanguage(run.language), blockIndex) ?? language;
      if (rich && run.href !== undefined && (typeof run.href !== 'string' || !isDocumentLink(run.href))) {
        problems.add(field + '.href', 'Use a valid HTTP or HTTPS link.');
      }
      if (content !== undefined) runs.push({ text: content, bold: run.bold === true, language: runLanguage,
        ...(rich && run.italic === true ? { italic: true } : {}), ...(rich && run.code === true ? { code: true } : {}),
        ...(rich && typeof run.href === 'string' ? { href: run.href } : {}) });
    }
    return runs;
  };
  const optionalText = (value: unknown, location: string) => value === undefined ? undefined : text(value, location);
  const beforeTitle = problems.count;
  const title = optionalText(doc?.title, 'document.title');
  if (title && problems.count === beforeTitle && !title.some(run => run.text.trim())) problems.add('document.title', 'Supply nonempty title text.');
  const subtitle = optionalText(doc?.subtitle, 'document.subtitle');
  const header = optionalText(doc?.header, 'document.header');
  const footer = optionalText(doc?.footer, 'document.footer');
  const rawBlocks = doc && !markdown ? problems.array(doc.blocks, options.part || (options.canonical && title) ? 0 : 1, 'document.blocks') : undefined;
  const blocks: Array<DocumentBlock | undefined> = [];
  let previousPageBreak = false;
  for (const [index, value] of (rawBlocks || []).entries()) {
    const at = 'document.blocks[' + index + ']';
    const before = problems.count;
    const block = problems.object(value, at, index);
    const type = block?.type;
    if (block && (!blockType(type) || (type === 'rule' && !rich))) problems.add(at + '.type',
      'Use heading, paragraph, clause, page-break, table, signature or chart. Keep list markers as text in consecutive paragraphs.', 'invalid-input', index);
    if (block && blockType(type)) {
      problems.fields(block, at, ['type', ...BLOCK_FIELDS[type], ...(rich ? ['indent', 'alignments'] : [])], index);
      // These layout values originate only from the host's Markdown conversion.
      const indent = rich && block.indent ? { indent: block.indent as import('./DocumentContracts').DocumentIndent } : {};
      if (type === 'page-break' && !options.part &&
        ((index === 0 && !(options.canonical && title)) || index === rawBlocks!.length - 1 || previousPageBreak)) {
        problems.add(at, 'A page-break cannot be first, last or consecutive.', 'invalid-input', index);
      }
      const problem = (field: string, message: string, code?: DocumentFailureCode) => problems.add(at + '.' + field, message, code, index);
      const blockText = (value: unknown, field: string, options?: { multiline?: boolean; inline?: boolean }) => text(value, at + '.' + field, index, options);
      const array = (value: unknown, field: string) => problems.array(value, 1, at + '.' + field, index);
      const content = (multiline: boolean) => blockText(block.content, 'content', { inline: true, multiline });
      let canonical: DocumentBlock;
      switch (type) {
        case 'heading':
          if (!(rich ? [1, 2, 3, 4, 5, 6] : [1, 2, 3]).includes(block.level as number)) problem('level', 'Use heading level 1, 2 or 3.');
          canonical = { type, level: block.level as 1 | 2 | 3 | 4 | 5 | 6, content: content(false), ...indent };
          break;
        case 'paragraph':
          // A misplaced text field already explains the missing content in this block.
          canonical = { type, content: block.content === undefined && Object.hasOwn(block, 'text') ? [] : content(true), ...indent };
          break;
        case 'clause':
          canonical = { type, label: blockText(block.label, 'label'), content: content(true) };
          break;
        case 'page-break':
          canonical = { type };
          break;
        case 'rule':
          canonical = { type, ...indent };
          break;
        case 'table': {
          const rawHeaders = array(block.headers, 'headers');
          if (rawHeaders && rawHeaders.length > DOCX_MAX_TABLE_COLUMNS) problem('headers', 'Use at most 63 table columns.', 'layout-unrepresentable');
          const headers = Array.from(rawHeaders ?? [], (cell, cellIndex) => blockText(cell, 'headers[' + cellIndex + ']'));
          const rows = Array.from((rich ? problems.array(block.rows, 0, at + '.rows', index) : array(block.rows, 'rows')) ?? [], (value, rowIndex) => {
            const field = 'rows[' + rowIndex + ']';
            if (!Array.isArray(value)) { problem(field, 'Expected a table row array.'); return []; }
            if (rawHeaders && value.length !== rawHeaders.length) problem(field, 'Each table row must have exactly as many cells as headers.');
            return Array.from(value, (cell, cellIndex) => blockText(cell, field + '[' + cellIndex + ']'));
          });
          canonical = { type, headers, rows, ...indent,
            ...(rich && Array.isArray(block.alignments) ? { alignments: block.alignments } : {}) };
          break;
        }
        case 'signature': {
          const parties = Array.from(array(block.parties, 'parties') ?? []).flatMap((value, partyIndex) => {
            const field = 'parties[' + partyIndex + ']';
            const party = problems.object(value, at + '.' + field, index);
            if (!party) return [];
            problems.fields(party, at + '.' + field, ['label', 'name'], index);
            return [{ label: blockText(party.label, field + '.label'),
              ...(party.name === undefined ? {} : { name: blockText(party.name, field + '.name') }) }];
          });
          canonical = { type, parties };
          break;
        }
        case 'chart': {
          if (block.kind !== 'bar' && block.kind !== 'line') problem('kind', 'Use bar or line.');
          const chartText = (value: unknown, field: string) => {
            const before = problems.count;
            const runs = blockText(value, field);
            if (problems.count !== before) return runs;
            if (runs.some(run => /[\u0085\u2028\u2029]/u.test(run.text))) problem(field, 'Supply single-line chart text.');
            else if (!runs.some(run => /[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}]/u.test(run.text))) {
              problem(field, 'Supply nonempty visible chart text.');
            }
            return runs;
          };
          const title = chartText(block.title, 'title');
          const rawCategories = array(block.categories, 'categories');
          const rawSeries = array(block.series, 'series');
          const beforeBound = problems.count;
          problems.check(at, () => validateChartPointBound(rawCategories?.length ?? 0, rawSeries?.length ?? 0, 'series', index), index);
          const withinBound = problems.count === beforeBound;
          const categories = withinBound ? Array.from(rawCategories ?? [], (value, i) => chartText(value, 'categories[' + i + ']')) : [];
          const series = withinBound ? Array.from(rawSeries ?? []).flatMap((value, i) => {
            const field = 'series[' + i + ']';
            const item = problems.object(value, at + '.' + field, index);
            if (!item) return [];
            problems.fields(item, at + '.' + field, ['label', 'values'], index);
            const label = chartText(item.label, field + '.label');
            const rawValues = Array.isArray(item.values) ? item.values as unknown[] : undefined;
            if (!rawValues || (rawCategories && rawValues.length !== rawCategories.length)) {
              problem(field + '.values', 'Supply exactly one numeric value per category.');
            }
            const values = Array.from(rawValues ?? []).flatMap((value, j) => {
              if (typeof value === 'number' && Number.isFinite(value)) return [value === 0 ? 0 : value];
              problem(field + '.values[' + j + ']', 'Supply a finite number.');
              return [];
            });
            return [{ label, values }];
          }) : [];
          const x_label = block.x_label === undefined ? undefined : chartText(block.x_label, 'x_label');
          const y_label = block.y_label === undefined ? undefined : chartText(block.y_label, 'y_label');
          const source_note = block.source_note === undefined ? undefined : chartText(block.source_note, 'source_note');
          if (block.data_table !== undefined && typeof block.data_table !== 'boolean') problem('data_table', 'Use boolean true or false.');
          canonical = { type, kind: block.kind as 'bar' | 'line', title, categories, series,
            ...(x_label === undefined ? {} : { x_label }), ...(y_label === undefined ? {} : { y_label }),
            ...(source_note === undefined ? {} : { source_note }),
            ...(typeof block.data_table === 'boolean' ? { data_table: block.data_table } : {}) };
          break;
        }
      }
      blocks[index] = problems.count === before ? canonical : undefined;
    } else {
      blocks[index] = undefined;
    }
    previousPageBreak = type === 'page-break';
  }
  const bindings = raw.source_bindings === undefined ? undefined : validateDocumentSourceBindings(raw.source_bindings, blocks,
    error => problems.add(error.location, error.issue, error.code), rawBlocks === undefined);
  problems.finish();
  let parsed: DocumentBlock[] | undefined;
  if (markdown && !options.part) {
    parsed = parseDocumentMarkdown(doc!.markdown as string, language, tableBodyWidth(doc?.page === 'letter' ? 'letter' : 'a4'), (position, construct) => {
      const nextStep = construct === 'Math syntax' ? 'To show a dollar sign, write \\$.' : 'Remove it or use a supported document input.';
      problems.add(markdownLocation(position), construct + ' is unsupported. ' + nextStep);
    });
    if (!parsed.length && !problems.count) problems.add('document.markdown', 'Supply Markdown with visible document content.');
    problems.finish();
  }
  const request: CanonicalDocumentRequest = { schema_version: 1, path: path as string, format: format!, template: raw.template as 'contract-v1' | 'report-v1',
    ...(bindings?.length ? { source_bindings: bindings } : {}),
    document: { ...(title ? { title } : {}), ...(subtitle ? { subtitle } : {}), language, page: doc?.page === 'letter' ? 'letter' : 'a4',
      ...(header ? { header } : {}), ...(footer ? { footer } : {}), blocks: parsed ?? blocks as DocumentBlock[],
      ...(rich || parsed ? { markdownBody: true as const } : {}),
      ...(markdown && options.part ? { markdown: doc!.markdown as string } : {}) } };
  return options.finalizeTitle && !options.part ? finalizeDocumentTitle(request) : request;
}

/** Once, at render admission after draft assembly; never while capturing an individual draft part. */
function finalizeDocumentTitle(request: CanonicalDocumentRequest): CanonicalDocumentRequest {
  const first = request.document.blocks[0];
  if (first?.type !== 'heading' || first.level !== 1 || first.indent) return request;
  const plain = (value: DocumentText) => documentPlainText(value).trim().replace(/\s+/g, ' ');
  const title = request.document.title;
  if (request.document.markdownBody && title) return request;
  if (!title && !plain(first.content)) return request;
  if (title && plain(title) !== plain(first.content)) return request;
  return { ...request,
    ...(request.source_bindings ? { source_bindings: request.source_bindings.map(binding => ({ ...binding, block_index: binding.block_index - 1 })) } : {}),
    document: { ...request.document, title: title ?? first.content, blocks: request.document.blocks.slice(1) } };
}

/** Metadata only: an omitted visible title never creates a filename paragraph. */
export function documentMetadataTitle(request: { document: CanonicalDocumentRequest['document']; path?: string }): string {
  return request.document.title ? documentPlainText(request.document.title)
    : canonicalDocumentTextContent(parse(request.path ?? 'document').name, false);
}
