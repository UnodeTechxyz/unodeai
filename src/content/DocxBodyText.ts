import { SaxesParser } from 'saxes';
import { scanDocxXml, WORD_NAMESPACES } from './DocxAcceptedText';

const COMPATIBILITY = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const MATH_NAMESPACES = new Set(['http://schemas.openxmlformats.org/officeDocument/2006/math', 'http://purl.oclc.org/ooxml/officeDocument/math']);
// The body reader understands the text carried by these Word extension containers.
const CHOICE_NAMESPACES = new Set([
  ...WORD_NAMESPACES, ...MATH_NAMESPACES,
  'http://schemas.microsoft.com/office/word/2010/wordprocessingShape',
  'http://schemas.microsoft.com/office/word/2010/wordprocessingGroup',
  'http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas',
  'http://schemas.microsoft.com/office/word/2010/wordml',
  'http://schemas.microsoft.com/office/word/2012/wordml',
]);
const UNSUPPORTED_BODY_LIMIT = 'Some Word body text may be missing because its format is unsupported.';
const MALFORMED_LIMIT = 'The main Word XML is malformed. Text at and after the first XML error may be missing.';

type Paragraph = { kind: 'paragraph'; chunks: string[]; text: string };
type Cell = { blocks: Block[]; explicit: boolean };
type Row = { kind: 'row'; cells: Cell[]; hasText: boolean };
type Block = Paragraph | Row;

function hasText(block: Block): boolean {
  return block.kind === 'paragraph' ? block.text.length > 0 : block.hasText;
}

/** Render the cell and paragraph separators without copying a nested row's text through each ancestor. */
function renderTableText(body: Block[]): string {
  const pending: Array<Block | string> = [];
  const output: string[] = [];
  const pushBlocks = (blocks: Block[], separator: string) => {
    let later = false;
    for (let index = blocks.length - 1; index >= 0; index--) {
      const block = blocks[index];
      if (!hasText(block)) continue;
      if (later) pending.push(separator);
      pending.push(block);
      later = true;
    }
  };
  pushBlocks(body, '\n\n');
  while (pending.length) {
    const item = pending.pop()!;
    if (typeof item === 'string') output.push(item);
    else if (item.kind === 'paragraph') output.push(item.text);
    else {
      for (let index = item.cells.length - 1; index >= 0; index--) {
        pushBlocks(item.cells[index].blocks, ' ');
        if (index > 0) pending.push('\t');
      }
    }
  }
  return output.join('');
}

/** Read the accepted main part once. Both views use the same visible paragraph blocks. */
export function docxBodyText(xml: string, progress: () => void, taskDocumentView = false): {
  blocks: string[]; documentText?: string; coverageLimits: string[];
} {
  // Keep in-scope bindings in a map. Saxes' namespace mode searches ancestors for each QName,
  // which becomes quadratic for deeply nested malformed input with a root-level declaration.
  const parser = new SaxesParser({ xmlns: false });
  const namespaces = new Map<string, string>();
  const stack: Array<{ bindings: Array<[string, string | undefined]>; wordLocal?: string; close?: () => void }> = [];
  const body: Block[] = [];
  const paragraphs: Paragraph[] = [];
  const rows: Row[] = [];
  let group: Block[] | undefined = body;
  let row: Row | undefined;
  let paragraph: Paragraph | undefined;
  let text: string[] | undefined;
  let skippedDepth = 0;
  let alternate: { depth: number; sawChoice: boolean; selected: boolean } | undefined;
  let unsupportedBody = false;
  const malformed = new Error('malformed-word-body');

  const append = (block: Block) => {
    if (!group) {
      group = [];
      row!.cells.push({ blocks: group, explicit: false });
    }
    group.push(block);
  };
  const addParagraph = () => {
    const block: Paragraph = { kind: 'paragraph', chunks: [], text: '' };
    append(block);
    paragraphs.push(block);
    return block;
  };

  parser.on('error', () => { throw malformed; });
  parser.on('opentag', tag => {
    const frame: typeof stack[number] = { bindings: [] };
    stack.push(frame);
    const depth = stack.length;
    if (skippedDepth) return;
    for (const [name, value] of Object.entries(tag.attributes)) {
      if (name !== 'xmlns' && !name.startsWith('xmlns:')) continue;
      const prefix = name === 'xmlns' ? '' : name.slice(6);
      frame.bindings.push([prefix, namespaces.get(prefix)]);
      namespaces.set(prefix, value);
    }
    const colon = tag.name.indexOf(':');
    const prefix = colon < 0 ? '' : tag.name.slice(0, colon);
    const local = tag.name.slice(colon + 1);
    const uri = namespaces.get(prefix);
    // The legacy reader could read Word tags in files missing the conventional xmlns:w binding.
    const legacyWord = prefix === 'w' && uri === undefined;
    if (!legacyWord && prefix && !uri) throw malformed;

    if (uri === COMPATIBILITY) {
      if (local === 'AlternateContent') {
        const parent = alternate;
        const current = { depth, sawChoice: false, selected: false };
        alternate = current;
        frame.close = () => {
          if (current.sawChoice && !current.selected) unsupportedBody = true;
          alternate = parent;
        };
      } else if (alternate && depth === alternate.depth + 1) {
        if (local === 'Choice') {
          alternate.sawChoice = true;
          const requires = tag.attributes.Requires?.trim();
          if (alternate.selected || !requires || !requires.split(/\s+/).every(name => CHOICE_NAMESPACES.has(namespaces.get(name) ?? ''))) {
            skippedDepth = depth;
          } else alternate.selected = true;
        } else if (local === 'Fallback') {
          if (alternate.selected) skippedDepth = depth;
          else alternate.selected = true;
        }
      }
      return;
    }
    const word = legacyWord || (uri !== undefined && WORD_NAMESPACES.has(uri));
    if (word) frame.wordLocal = local;
    else {
      if (uri === undefined || !MATH_NAMESPACES.has(uri)) return;
      if ((local === 'oMathPara' || local === 'oMath') && !paragraph) {
        paragraph = addParagraph();
        frame.close = () => { paragraph = undefined; };
        return;
      }
      if (local !== 't') return;
    }

    switch (local) {
      case 'p': {
        // Reserve the anchor's position on entry. A text box adds its own paragraphs
        // after it, while the outer paragraph keeps text seen after the box.
        const parent = paragraph;
        paragraph = addParagraph();
        frame.close = () => { paragraph = parent; };
        break;
      }
      case 't': {
        const parent = text;
        text = (paragraph ?? addParagraph()).chunks;
        frame.close = () => { text = parent; };
        break;
      }
      case 'tab':
      case 'br':
      case 'cr':
        if (local === 'tab' && stack.at(-2)?.wordLocal === 'tabs') break;
        (paragraph ?? addParagraph()).chunks.push(local === 'tab' ? '\t' : '\n');
        break;
      case 'tr': {
        const current: Row = { kind: 'row', cells: [], hasText: false };
        append(current);
        rows.push(current);
        const outerGroup = group;
        const outerRow = row;
        const outerParagraph = paragraph;
        group = undefined;
        row = current;
        paragraph = undefined;
        frame.close = () => { group = outerGroup; row = outerRow; paragraph = outerParagraph; };
        break;
      }
      case 'tc':
        if (row) {
          group = [];
          row.cells.push({ blocks: group, explicit: true });
          frame.close = () => { group = undefined; };
        }
        break;
    }
  });
  parser.on('closetag', () => {
    if (skippedDepth === stack.length) skippedDepth = 0;
    const frame = stack.pop()!;
    frame.close?.();
    for (const [prefix, previous] of frame.bindings) {
      if (previous === undefined) namespaces.delete(prefix);
      else namespaces.set(prefix, previous);
    }
  });
  const collectText = (chunk: string) => { text?.push(chunk); };
  parser.on('text', collectText);
  parser.on('cdata', collectText);

  const coverageLimits: string[] = [];
  try {
    scanDocxXml(parser, xml, progress);
  } catch (error) {
    if (error !== malformed) throw error;
    coverageLimits.push(MALFORMED_LIMIT);
  }
  if (unsupportedBody) coverageLimits.push(UNSUPPORTED_BODY_LIMIT);

  const blocks: string[] = [];
  for (const block of paragraphs) {
    block.text = block.chunks.join('');
    // Match the plain 1.0.2 view while retaining the original separators for numbered reads.
    const plain = block.text.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim();
    if (plain) blocks.push(plain);
  }
  if (!taskDocumentView) return { blocks, coverageLimits };
  for (let index = rows.length - 1; index >= 0; index--) {
    const current = rows[index];
    // Retain genuine empty cells. Malformed rows may also have loose blocks,
    // which occupy a cell only if they actually contain readable text.
    current.cells = current.cells.filter(cell => {
      const readable = cell.blocks.some(hasText);
      if (readable) current.hasText = true;
      return cell.explicit || readable;
    });
  }
  return { blocks, documentText: renderTableText(body), coverageLimits };
}
