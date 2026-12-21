import MarkdownIt from 'markdown-it';
import { DOCX_MAX_TABLE_COLUMNS, type DocumentAlignment, type DocumentBlock, type DocumentIndent, type DocumentText } from './DocumentContracts';
import { checkMarkdownInline, inlinePosition, invalidMarkdownCharacter, markdownCells, markdownLine, markdownPosition,
  markdownTextPositions, traceMarkdownInline, type MarkdownIssue } from './DocumentMarkdownSource';
import { canonicalDocumentTextContent } from './DocumentTextContent';
import { documentIndent, LIST_GUTTER, MAX_WORD_LIST_DEPTH } from './DocumentMarkdownLayout';

type MarkdownToken = MarkdownIt.Token;
const MAX_PARSER_NESTING = 64;
const parser = new MarkdownIt({ html: false, linkify: false, typographer: false, maxNesting: MAX_PARSER_NESTING });
// Retain the token for diagnostics. Only the application allowlist may admit a link to the canonical document.
parser.validateLink = () => true;
traceMarkdownInline(parser);
const nestingDrops = new WeakMap<MarkdownIt.Env, Array<{ line: number; offset: number }>>();
const tokenizeBlocks = parser.block.tokenize.bind(parser.block);
parser.block.tokenize = (state, start, end) => {
  if (state.level >= MAX_PARSER_NESTING) {
    const line = state.skipEmptyLines(start);
    if (line < end && state.sCount[line] >= state.blkIndent) {
      const startOfLine = state.bMarks[line] === 0 ? 0 : state.src.lastIndexOf('\n', state.bMarks[line] - 1) + 1;
      nestingDrops.get(state.env)?.push({ line, offset: state.bMarks[line] + state.tShift[line] - startOfLine });
    }
  }
  tokenizeBlocks(state, start, end);
};

export function parseDocumentMarkdown(source: string, language: string, pageWidth: number, issue: MarkdownIssue): DocumentBlock[] {
  const normalized = source.replace(/\r\n?/g, '\n');
  const rows = normalized.split('\n');
  let invalid = false;
  for (const [line, row] of rows.entries()) {
    for (const match of row.matchAll(invalidMarkdownCharacter)) {
      issue(markdownPosition(row, line, match.index), 'This character');
      invalid = true;
    }
  }
  if (invalid) return [];
  const env: MarkdownIt.Env = {};
  const dropped: Array<{ line: number; offset: number }> = [];
  nestingDrops.set(env, dropped);
  const tokens = parser.parse(normalized, env);
  for (const { line, offset } of dropped) issue(markdownPosition(rows[line], line, offset), 'List or quote nesting at this depth');
  const blocks: DocumentBlock[] = [];
  const lists: Array<{ id: number; next?: number; start: number; gutter: number; offset: number; pending: boolean }> = [];
  let quotes = 0;
  let listId = 0;
  let covered = 0;
  const indent = (): DocumentIndent | undefined => {
    const list = lists.at(-1);
    const marker = list?.pending
      ? { id: list.id, start: list.start, gutter: list.gutter, ...(list.next === undefined ? {} : { number: list.next++ }) } : undefined;
    if (list) list.pending = false;
    return quotes || lists.length ? { quotes, listDepth: lists.length, ...(list ? { listOffset: list.offset } : {}),
      ...(marker ? { marker } : {}) } : undefined;
  };
  const atBlock = (line: number) => {
    const row = rows[line];
    return markdownPosition(row, line, row.length - markdownLine(row).trimStart().length);
  };
  const checkGap = (end: number) => {
    for (; covered < end; covered++) {
      const text = markdownLine(rows[covered]).trimStart();
      if (/^\[\^[^\]]+\]:/.test(text)) issue(atBlock(covered), 'Footnote syntax');
    }
  };
  const placement = (line: number) => {
    const current = indent();
    if (current && (current.listDepth > MAX_WORD_LIST_DEPTH || documentIndent(current).left >= pageWidth)) {
      issue(atBlock(line), 'List or quote nesting at this depth');
    }
    return current ? { indent: current } : {};
  };
  const text = (value: string) => canonicalDocumentTextContent(value, true, true);
  const inline = (token: MarkdownToken, cell?: ReturnType<typeof markdownCells>[number], line?: number): DocumentText => {
    const { literalLinks, locate } = checkMarkdownInline(token, inlinePosition(rows, token, cell, line), issue, lists.at(-1)?.pending === true);
    // The scanner reports rejected decoded characters at their reference before canonicalizing other runs.
    const content = inlineRuns(token.children ?? [], language, value => text(value.replace(invalidMarkdownCharacter, '')), literalLinks);
    markdownTextPositions.set(content, locate);
    return content;
  };
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    const line = token.map?.[0] ?? 0;
    // Only leaf blocks cover source. Container maps also include reference definitions between their children.
    if (['paragraph_open', 'heading_open', 'table_open', 'hr', 'fence', 'code_block'].includes(token.type)) {
      checkGap(line);
      covered = Math.max(covered, token.map![1]);
    }
    switch (token.type) {
      case 'blockquote_open': quotes++; break;
      case 'blockquote_close': quotes--; break;
      case 'ordered_list_open':
      case 'bullet_list_open': {
        if (lists.at(-1)?.pending) blocks.push({ type: 'paragraph', content: [], ...placement(line) });
        const next = token.type === 'ordered_list_open' ? Number(token.attrGet('start') ?? 1) : undefined;
        const gutter = next === undefined ? LIST_GUTTER : orderedListGutter(tokens, index, next);
        lists.push({ id: ++listId, start: next ?? 1, next, gutter, offset: (lists.at(-1)?.offset ?? 0) + gutter, pending: false });
        break;
      }
      case 'ordered_list_close':
      case 'bullet_list_close': lists.pop(); break;
      case 'list_item_open': lists.at(-1)!.pending = true; break;
      case 'list_item_close':
        if (lists.at(-1)?.pending) blocks.push({ type: 'paragraph', content: [], ...placement(line) });
        break;
      case 'paragraph_open':
      case 'heading_open': {
        const content = inline(tokens[++index]);
        blocks.push(token.type === 'paragraph_open'
          ? { type: 'paragraph', content, ...placement(line) }
          : { type: 'heading', level: Number(token.tag.slice(1)) as 1 | 2 | 3 | 4 | 5 | 6, content, ...placement(line) });
        break;
      }
      case 'hr':
        if (lists.at(-1)?.pending) blocks.push({ type: 'paragraph', content: [], ...placement(line) });
        blocks.push({ type: 'rule', ...placement(line) });
        break;
      case 'code_block':
      case 'fence': {
        const label = token.info.trim();
        if (/^(?:mermaid|plantuml|dot|graphviz|math|latex|chart|signature)(?:\s|$)/i.test(label)) issue(atBlock(line), 'Diagram, math, chart or signature fence');
        if (token.type === 'fence' && !closedFence(token, rows)) issue(atBlock(line), 'Unclosed code fence');
        const body = token.content.replace(/\n$/, '');
        const content: DocumentText = [
          ...(label ? [{ text: text(label) + '\n', bold: true, language }] : []),
          { text: text(body), language, bold: false, code: true },
        ];
        markdownTextPositions.set(content, (char, occurrence) => {
          const end = token.map![1] - Number(token.type === 'fence' && closedFence(token, rows));
          for (let row = line; row < end; row++) {
            for (let offset = rows[row].indexOf(char); offset >= 0; offset = rows[row].indexOf(char, offset + char.length)) {
              if (occurrence-- === 0) return markdownPosition(rows[row], row, offset);
            }
          }
          return atBlock(line);
        });
        blocks.push({ type: 'paragraph', content, ...placement(line) });
        break;
      }
      case 'table_open': {
        if (lists.at(-1)?.pending) blocks.push({ type: 'paragraph', content: [], ...placement(line) });
        const block = markdownTable(tokens, index + 1, rows, inline, issue);
        blocks.push({ ...block.table, ...placement(line) });
        index = block.end;
        break;
      }
    }
  }
  checkGap(rows.length);
  return blocks;
}

function orderedListGutter(tokens: MarkdownToken[], index: number, start: number): number {
  const level = tokens[index].level;
  let last = start - 1;
  for (let cursor = index + 1; cursor < tokens.length && tokens[cursor].level > level; cursor++) {
    if (tokens[cursor].type === 'list_item_open' && tokens[cursor].level === level + 1) last++;
  }
  return Math.max(LIST_GUTTER, (String(last).length + 1) * 150);
}

function closedFence(token: MarkdownToken, rows: string[]): boolean {
  const [first, end] = token.map!;
  const bodyLines = token.content ? token.content.split('\n').length - Number(token.content.endsWith('\n')) : 0;
  return end - first === bodyLines + 2
    && new RegExp('^' + token.markup[0] + '{' + token.markup.length + ',}[ \\t]*$').test(markdownLine(rows[end - 1]).trimStart());
}

function inlineRuns(tokens: MarkdownToken[], language: string, text: (value: string) => string, literalLinks: Map<number, string>): DocumentText {
  const runs: DocumentText = [];
  let bold = 0;
  let italic = 0;
  let linkIndex = 0;
  let literal = false;
  let href: string | undefined;
  for (const token of tokens) {
    if (literal && token.type !== 'link_close') continue;
    switch (token.type) {
      case 'strong_open': bold++; break;
      case 'strong_close': bold--; break;
      case 'em_open': italic++; break;
      case 'em_close': italic--; break;
      case 'link_open': {
        const source = literalLinks.get(linkIndex++);
        literal = source !== undefined;
        if (literal) runs.push({ text: text(source!), language, bold: bold > 0, ...(italic ? { italic: true } : {}) });
        else href = String(token.attrGet('href') ?? '') || undefined;
        break;
      }
      case 'link_close': literal = false; href = undefined; break;
      case 'text':
      case 'code_inline':
      case 'hardbreak':
      case 'softbreak': {
        const value = token.type === 'hardbreak' ? '\n' : token.type === 'softbreak' ? ' '
          : token.type === 'text' ? token.content.replace(/[\t]/g, ' ') : token.content;
        if (value) runs.push({ text: text(value), language, bold: bold > 0, ...(italic ? { italic: true } : {}),
          ...(token.type === 'code_inline' ? { code: true } : {}), ...(href ? { href } : {}) });
        break;
      }
    }
  }
  return runs;
}

function markdownTable(tokens: MarkdownToken[], start: number, source: string[],
  inline: (token: MarkdownToken, cell: ReturnType<typeof markdownCells>[number], line: number) => DocumentText,
  issue: MarkdownIssue): { table: Extract<DocumentBlock, { type: 'table' }>; end: number } {
  const rows: DocumentText[][] = [];
  const alignments: DocumentAlignment[] = [];
  let end = start;
  while (tokens[end].type !== 'table_close') {
    const token = tokens[end++];
    if (token.type !== 'tr_open') continue;
    const line = token.map![0];
    const row = source[line];
    const prefix = row.length - markdownLine(row).length;
    const cells = markdownCells(row, prefix);
    const content: DocumentText[] = [];
    while (tokens[end].type !== 'tr_close') {
      const opening = tokens[end++];
      if (opening.type === 'th_open') {
        const alignment = String(opening.attrGet('style') ?? '').split(':')[1];
        alignments.push(alignment === 'center' || alignment === 'right' ? alignment : 'left');
      }
      const child = tokens[end++];
      const cell = cells[content.length] ?? { text: '', offsets: [] };
      content.push(inline(child, cell, line));
      end++; // th_close or td_close
    }
    if (cells.length !== content.length || content.length > DOCX_MAX_TABLE_COLUMNS) {
      issue(markdownPosition(row, line, cells[content.length]?.offsets[0] ?? prefix), 'Table row with an incompatible number of cells');
    }
    rows.push(content);
  }
  return { table: { type: 'table', headers: rows[0], rows: rows.slice(1), alignments }, end };
}
