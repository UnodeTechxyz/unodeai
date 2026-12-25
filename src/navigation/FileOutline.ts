import { CODE_NAVIGATION_PAGE_SIZE, type NavigationDocument, type NavigationStatus, type RawRange } from './CodeNavigation';

export const FILE_OUTLINE_PAGE_BUDGET = 7000;
const CURSOR_PLACEHOLDER = '00000000-0000-0000-0000-000000000000';
export const NO_OUTLINE_MESSAGE = "No outline is available from the editor's language service. An empty outline does not prove this file has no symbols.";

export interface RawOutlineSymbol {
  name?: string;
  kind?: string;
  range?: RawRange;
  children?: readonly RawOutlineSymbol[];
}

export interface RawOutline {
  roots: readonly RawOutlineSymbol[];
  /** The provider returned symbols for other documents. Their locations and counts stay private. */
  incomplete?: true;
}

export interface FileOutlineSymbol {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  children?: FileOutlineSymbol[];
}

export interface FileOutlineResult {
  status: NavigationStatus;
  symbols: FileOutlineSymbol[];
  returned: number;
  total: number;
  unsupported: number;
  complete: boolean;
  firstOrdinal?: number;
  parentLinks?: { childOrdinal: number; parentOrdinal: number }[];
  nextCursor?: string;
  documentVersion?: number;
  unsaved?: boolean;
  reason?: string;
  message?: string;
}

interface OutlineNode {
  symbol: FileOutlineSymbol;
  parent?: OutlineNode;
}

type DocumentFacts = { documentVersion: number; unsaved: boolean };

export function emptyFileOutline(status: NavigationStatus, fields: Partial<FileOutlineResult> = {}): FileOutlineResult {
  // A missing document-symbol answer leaves the outline incomplete, including the no-provider case.
  return { status, symbols: [], returned: 0, total: 0, unsupported: 0, complete: false, ...fields };
}

function toSymbol(raw: RawOutlineSymbol, lengths: readonly number[]): FileOutlineSymbol | undefined {
  if (typeof raw.name !== 'string' || !raw.name.trim() || typeof raw.kind !== 'string' || !raw.kind.trim() || !raw.range) return undefined;
  const { startLine, startCharacter, endLine, endCharacter } = raw.range;
  if (![startLine, startCharacter, endLine, endCharacter].every(n => Number.isSafeInteger(n) && n >= 0)) return undefined;
  if (startLine >= lengths.length || startCharacter > lengths[startLine]
    || endLine >= lengths.length || endCharacter > lengths[endLine]
    || endLine < startLine || endLine === startLine && endCharacter < startCharacter) return undefined;
  return { name: raw.name, kind: raw.kind, startLine: startLine + 1,
    endLine: endLine > startLine && endCharacter === 0 ? endLine : endLine + 1 };
}

/** Bound and identify each page using the JSON shape actually sent by every route. */
function outlinePage(nodes: readonly OutlineNode[], start: number, end: number, unsupported: number, incomplete: boolean,
  facts: DocumentFacts, ordinals: ReadonlyMap<OutlineNode, number>, cursor?: string): FileOutlineResult {
  const symbols: FileOutlineSymbol[] = [];
  const inPage = new Map<OutlineNode, FileOutlineSymbol>();
  const parentLinks: NonNullable<FileOutlineResult['parentLinks']> = [];
  for (let index = start; index < end; index++) {
    const node = nodes[index];
    const item = { ...node.symbol };
    inPage.set(node, item);
    let parent = node.parent;
    while (parent && !ordinals.has(parent)) parent = parent.parent;
    const localParent = parent && inPage.get(parent);
    if (localParent) (localParent.children ??= []).push(item);
    else {
      symbols.push(item);
      const parentOrdinal = parent && ordinals.get(parent);
      if (parentOrdinal !== undefined) parentLinks.push({ childOrdinal: index + 1, parentOrdinal });
    }
  }
  return {
    status: 'ok', symbols, returned: end - start, total: nodes.length, unsupported,
    firstOrdinal: start + 1, ...(parentLinks.length ? { parentLinks } : {}),
    complete: !cursor && !incomplete && unsupported === 0, ...facts, ...(cursor ? { nextCursor: cursor } : {}),
  };
}

export function snapshotOutlineDocument(document: NavigationDocument): { facts: DocumentFacts; lengths: number[] } {
  return { facts: { documentVersion: document.version, unsaved: document.isDirty },
    lengths: Array.from({ length: document.lineCount }, (_, index) => document.lineText(index).length) };
}

/** Provider preorder stays intact when a discarded parent's supported descendants can still be returned. */
export function paginateFileOutline(raw: RawOutline | undefined, snapshot: ReturnType<typeof snapshotOutlineDocument>): FileOutlineResult[] {
  const { facts, lengths } = snapshot;
  if (!raw || !raw.roots.length) return [emptyFileOutline('not-available', { ...facts,
    reason: raw?.incomplete ? 'unsupported-symbols' : 'no-provider-or-no-locations', message: NO_OUTLINE_MESSAGE })];
  let nodes: OutlineNode[] = [];
  let unsupported = 0;
  const ancestors = new Set<RawOutlineSymbol>();
  const pending: Array<{ raw: RawOutlineSymbol; parent?: OutlineNode; leave?: true }> = raw.roots.slice().reverse().map(item => ({ raw: item }));
  while (pending.length) {
    const { raw: item, parent, leave } = pending.pop()!;
    if (leave) { ancestors.delete(item); continue; }
    if (ancestors.has(item)) { unsupported++; continue; }
    const symbol = toSymbol(item, lengths);
    const node = symbol ? { symbol, parent } : undefined;
    if (node) nodes.push(node);
    else unsupported++;
    if (item.children?.length) {
      ancestors.add(item);
      pending.push({ raw: item, leave: true });
      for (let index = item.children.length - 1; index >= 0; index--) {
        pending.push({ raw: item.children[index], parent: node ?? parent });
      }
    }
  }
  let ordinals = new Map<OutlineNode, number>();
  while (nodes.length) {
    ordinals = new Map(nodes.map((node, index) => [node, index + 1]));
    const kept = nodes.filter((_, index) => JSON.stringify(outlinePage(nodes, index, index + 1, unsupported,
      raw.incomplete === true, facts, ordinals, index + 1 < nodes.length ? CURSOR_PLACEHOLDER : undefined)).length <= FILE_OUTLINE_PAGE_BUDGET);
    if (kept.length === nodes.length) break;
    unsupported += nodes.length - kept.length;
    nodes = kept;
  }
  if (!nodes.length) return [emptyFileOutline('not-available', { ...facts, unsupported,
    reason: 'unsupported-symbols', message: NO_OUTLINE_MESSAGE })];
  const pages: FileOutlineResult[] = [];
  for (let start = 0; start < nodes.length;) {
    let end = start + 1;
    const page = (stop: number) => outlinePage(nodes, start, stop, unsupported, raw.incomplete === true, facts,
      ordinals, stop < nodes.length ? CURSOR_PLACEHOLDER : undefined);
    while (end < nodes.length && end - start < CODE_NAVIGATION_PAGE_SIZE && JSON.stringify(page(end + 1)).length <= FILE_OUTLINE_PAGE_BUDGET) end++;
    pages.push(page(end));
    start = end;
  }
  return pages;
}
