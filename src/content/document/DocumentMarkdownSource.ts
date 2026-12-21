import type MarkdownIt from 'markdown-it';
import type { DocumentText } from './DocumentContracts';
type MarkdownToken = MarkdownIt.Token;

export interface MarkdownPosition { line: number; column: number }
export type MarkdownIssue = (position: MarkdownPosition, construct: string) => void;
export const invalidMarkdownCharacter = /[\x00-\x08\x0b-\x1f\uD800-\uDFFF\uFFFE\uFFFF]/gu;
export const markdownLocation = ({ line, column }: MarkdownPosition) => 'Line ' + line + ', column ' + column;

export const markdownLine = (row: string) => row.replace(/^(?:[ \t]*>[ \t]?|[ \t]*(?:[-+*]|\d{1,9}[.)])(?=[ \t])[ \t])*/, '');
export const markdownPosition = (row: string, line: number, offset: number) => ({
  line: line + 1, column: Array.from(row.slice(0, offset)).length + 1,
});

type Cell = { text: string; offsets: number[] };
/** Recover cell boundaries from the original row, including pipes unescaped by the tokenizer. */
export function markdownCells(row: string, prefix: number): Cell[] {
  const cells: Cell[] = [];
  let text = '';
  let offsets: number[] = [];
  const push = () => {
    const start = text.length - text.trimStart().length;
    cells.push({ text: text.trim(), offsets: offsets.slice(start, text.trimEnd().length) });
    text = '';
    offsets = [];
  };
  const start = prefix + row.slice(prefix).search(/\S|$/);
  const end = row.trimEnd().length;
  for (let index = start; index < end; index++) {
    if (row[index] === '|' && row[index - 1] !== '\\') {
      if (index !== start) push();
      if (index === end - 1) return cells;
    } else {
      if (row[index] === '|' && text.endsWith('\\')) { text = text.slice(0, -1); offsets.pop(); }
      text += row[index];
      offsets.push(index);
    }
  }
  push();
  return cells;
}

export function inlinePosition(rows: string[], token: MarkdownToken, cell?: Cell, rowIndex?: number) {
  const first = rowIndex ?? token.map![0];
  if (cell) return (offset: number) => markdownPosition(rows[first], first, cell.offsets[offset] ?? 0);
  let start = 0;
  const segments = token.content.split('\n').map((text, index) => {
    const row = rows[first + index];
    const indent = row.length - markdownLine(row).length;
    const found = row.slice(indent).lastIndexOf(text);
    const segment = { row, offset: found < 0 ? row.lastIndexOf(text) : indent + found, start };
    start += text.length + 1;
    return segment;
  });
  return (offset: number): MarkdownPosition => {
    let line = 0;
    let end = segments.length;
    while (end - line > 1) {
      const middle = (line + end) >>> 1;
      if (segments[middle].start <= offset) line = middle;
      else end = middle;
    }
    const segment = segments[line];
    return markdownPosition(segment.row, first + line, Math.max(0, segment.offset) + offset - segment.start);
  };
}

export function isDocumentLink(target: string): boolean {
  if (!/^https?:\/\/[^/\\\s]/i.test(target) || /[\\\s\x00-\x1f\x7f]/.test(target)) return false;
  try { return !!new URL(target).hostname; } catch { return false; }
}

type InlineSpan = { token: MarkdownToken; end: number; entity?: string };
const inlineSpans = new WeakMap<MarkdownToken[], Map<number, InlineSpan>>();
const labelEnds = new WeakMap<MarkdownToken, number>();

/** Record positions from the parser's successful rules while their source offsets are still available. */
export function traceMarkdownInline(parser: MarkdownIt.MarkdownIt): void {
  const inline = parser.inline;
  const tokenize = inline.tokenize.bind(inline);
  inline.tokenize = state => {
    const opening = state.tokens.at(-1);
    if (opening?.type === 'link_open') labelEnds.set(opening, state.posMax);
    tokenize(state);
  };

  const getRules = inline.ruler.getRules.bind(inline.ruler);
  // Rebuild this traced rule list if the parser's inline rules change.
  const traced = getRules('').map(rule => (state: Parameters<typeof rule>[0], silent: boolean) => {
    const start = state.pos;
    const first = state.tokens.length + Number(!!state.pending);
    if (!rule(state, silent)) return false;
    if (silent) return true;
    const token = state.tokens[first];
    const strike = state.src[start] === '~' && token?.content.startsWith('~');
    if (strike || token && ['link_open', 'image', 'code_inline', 'text_special'].includes(token.type)) {
      let spans = inlineSpans.get(state.tokens);
      if (!spans) inlineSpans.set(state.tokens, spans = new Map());
      if (strike) {
        let offset = start;
        for (let index = first; index < state.tokens.length; index++) {
          const delimiter = state.tokens[index];
          spans.set(offset, { token: delimiter, end: offset + delimiter.content.length });
          offset += delimiter.content.length;
        }
      } else spans.set(start, { token, end: state.pos, ...(token.info === 'entity' ? { entity: token.content } : {}) });
    }
    return true;
  });
  inline.ruler.getRules = chain => chain === '' ? traced : getRules(chain);
}

const rawTag = /(?:<\/[a-z][a-z\d-]*\s*>|<[a-z][a-z\d-]*(?:\s+[a-z_:][\w.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>\x60]+))?)*\s*\/?>)/iy;
const rawSections = [['<!--', '-->'], ['<?', '?>'], ['<![CDATA[', ']]>']] as const;
const rawDeclaration = /<![A-Z][^<>]*>/iy;
// A single-dollar pair needs a math signal. A backslash escapes the next character, including a dollar delimiter.
const extension = /(?:\[\^[^\[\]\n]+\]|\$\$|\$(?=[^\s$])[^$\n\\^_{}]*(?:\\[^\n]|[\^_{}])(?:\\[^\n]|[^\\$\n])*(?<=[^\s\\])\$(?!\d)|:::(?:chart|signature|mermaid|diagram)\b|\{\{(?:chart|signature|diagram)\b)/iy;
const task = /^\[[ xX]\](?:[ \t\n]|$)/;

type SourceEdit = { start: number; end: number; text?: string };
type GlyphPosition = (char: string, occurrence: number) => MarkdownPosition;
export const markdownTextPositions = new WeakMap<DocumentText, GlyphPosition>();

export function markdownGlyphPosition(text: DocumentText, runIndex: number, scalarIndex: number): MarkdownPosition | undefined {
  const locate = markdownTextPositions.get(text);
  if (!locate) return undefined;
  const before = Array.from(text[runIndex].text).slice(0, scalarIndex + 1);
  const char = before.pop()!;
  let occurrence = before.filter(scalar => scalar === char).length;
  for (const run of text.slice(0, runIndex)) {
    for (const scalar of run.text) if (scalar === char) occurrence++;
  }
  return locate(char, occurrence);
}

function visibleLinkLabels(tokens: readonly MarkdownToken[]): Set<MarkdownToken> {
  const visible = new Set<MarkdownToken>();
  const links: MarkdownToken[] = [];
  for (const token of tokens) {
    if (token.type === 'link_open') links.push(token);
    else if (token.type === 'link_close') links.pop();
    else if (links.length && ['text', 'code_inline', 'image'].includes(token.type) && token.content.trim()) {
      for (const link of links) visible.add(link);
    }
  }
  return visible;
}

/** Check unsupported constructs once, following the parser through code, entities and link destinations. */
export function checkMarkdownInline(token: MarkdownToken, position: (offset: number) => MarkdownPosition,
  issue: MarkdownIssue, taskStart: boolean) {
  const source = token.content;
  const spans = token.children && inlineSpans.get(token.children);
  const codeSpans = [...(spans ?? [])].filter(([, span]) => span.token.type === 'code_inline').sort(([a], [b]) => a - b);
  const literalLinks = new Map<number, string>();
  const visible = visibleLinkLabels(token.children ?? []);
  const edits: SourceEdit[] = [];
  const sectionEnds = new Map<string, number>();
  let codeIndex = 0;
  let plainStart = 0;
  let plain = source.slice(0, codeSpans[0]?.[0]);
  let linkIndex = 0;
  let escapedImageLabel = -1;
  let openLink: { label: number; tail: number } | undefined;
  for (let offset = 0; offset < source.length;) {
    // Match only within the text before the next code span, keeping offsets in the original source.
    const code = codeSpans[codeIndex];
    if (code && offset >= code[0]) {
      plainStart = code[1].end;
      offset = Math.max(offset, plainStart);
      plain = source.slice(plainStart, codeSpans[++codeIndex]?.[0]);
      sectionEnds.clear();
      continue;
    }
    if (openLink?.label === offset) {
      edits.push({ start: offset, end: openLink.tail });
      offset = openLink.tail;
      openLink = undefined;
      continue;
    }
    const char = source[offset];
    const plainOffset = offset - plainStart;
    const span = spans?.get(offset);
    const report = (construct: string) => issue(position(offset), construct);
    if (span?.entity !== undefined) {
      if (span.entity.match(invalidMarkdownCharacter)) report('This character');
      edits.push({ start: offset, end: span.end, text: span.entity });
      offset = span.end;
      continue;
    }
    if (char === '\\' && /[!-/:-@[-\x60{-~]/.test(source[offset + 1] ?? '')) {
      if (source.startsWith('\\![', offset)) escapedImageLabel = offset + 2;
      offset += 2;
      continue;
    }
    if (char === '<') {
      let end = 0;
      for (const [prefix, closer] of rawSections) {
        if (plain.slice(plainOffset, plainOffset + prefix.length).toUpperCase() !== prefix.toUpperCase()) continue;
        const after = plainOffset + prefix.length;
        let next = sectionEnds.get(closer);
        if (next === undefined || next >= 0 && next < after) {
          next = plain.indexOf(closer, after);
          sectionEnds.set(closer, next);
        }
        if (next >= 0) end = next + closer.length;
        break;
      }
      if (!end) {
        rawTag.lastIndex = rawDeclaration.lastIndex = plainOffset;
        if (rawTag.test(plain)) end = rawTag.lastIndex;
        else if (plain.startsWith('<!', plainOffset) && rawDeclaration.test(plain)) end = rawDeclaration.lastIndex;
      }
      if (end) { report('Raw HTML'); offset = plainStart + end; continue; }
    }
    if ('$[:{'.includes(char)) {
      extension.lastIndex = plainOffset;
      if (extension.test(plain)) {
        report(char === '[' ? 'Footnote syntax' : char === '$' ? 'Math syntax' : 'Diagram, chart or signature directive');
        offset = plainStart + extension.lastIndex;
        continue;
      }
    }
    if (taskStart && offset === 0 && task.test(source)) report('Task-list syntax');
    if (span?.token.type === 's_open') report('Strikethrough syntax');
    if (span?.token.type === 'image') {
      report('Image syntax');
      offset = span.end;
      continue;
    }
    if (span?.token.type === 'link_open') {
      const ordinal = linkIndex++;
      const label = labelEnds.get(span.token);
      if (label !== undefined && offset === escapedImageLabel) {
        literalLinks.set(ordinal, source.slice(offset, span.end));
        offset = span.end;
        continue;
      }
      if (!isDocumentLink(String(span.token.attrGet('href') ?? '')) || !visible.has(span.token)) report('Link target or label');
      if (label === undefined) {
        offset = span.end;
        continue;
      }
      openLink = { label, tail: span.end };
    }
    offset++;
  }
  return { literalLinks, locate: (char: string, occurrence: number) => locateMarkdownGlyph(source, edits, position, char, occurrence) };
}

function locateMarkdownGlyph(source: string, edits: readonly SourceEdit[], position: (offset: number) => MarkdownPosition,
  char: string, occurrence: number): MarkdownPosition {
  let match = source.indexOf(char);
  for (const edit of [...edits, { start: source.length, end: source.length }]) {
    while (match >= 0 && match < edit.start) {
      if (occurrence-- === 0) return position(match);
      match = source.indexOf(char, match + char.length);
    }
    for (const scalar of edit.text ?? '') if (scalar === char && occurrence-- === 0) return position(edit.start);
    if (match >= 0 && match < edit.end) match = source.indexOf(char, edit.end);
  }
  return position(0);
}
