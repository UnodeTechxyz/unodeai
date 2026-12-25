import { describe, expect, it, vi } from 'vitest';
import {
  CodeNavigationService, FILE_OUTLINE_SPEC, codeNavigationToolSpecsForHost,
  codePointBefore, importNotFollowed, inImportStatement, isIdentifierSymbol, orderNavigationLocations, parseNavigationArgs, symbolMatches,
  type NavigationDocument,
} from '../CodeNavigation';
import { paginateFileOutline, snapshotOutlineDocument, type RawOutlineSymbol } from '../FileOutline';

describe('identifier boundaries are decided by code point, not ASCII \\b', () => {
  it.each([
    ['id', true], ['$el', true], ['_x1', true], ['编号', true], ['\u{10400}x', true],
    ['obj.id', false], ['+', false], ['1x', false], ['a-b', false],
  ])('%j is an identifier: %s', (symbol, expected) => {
    expect(isIdentifierSymbol(symbol)).toBe(expected);
  });

  it('decodes a surrogate pair before the match instead of treating its low half as a separator', () => {
    expect(codePointBefore('\u{10400}id', 2)).toBe('\u{10400}');
    expect(codePointBefore('id', 0)).toBeUndefined();
  });

  it('whole identifiers skip substrings; literals count every non-overlapping occurrence', () => {
    expect(symbolMatches('valid id valid_id id', 'id')).toEqual({ mode: 'whole-identifier', starts: [6, 18] });
    expect(symbolMatches('a+b+c', '+')).toEqual({ mode: 'literal', starts: [1, 3] });
    expect(symbolMatches('x.y.z x.y', 'x.y')).toEqual({ mode: 'literal', starts: [0, 6] });
    expect(symbolMatches('café id', 'caf')).toEqual({ mode: 'whole-identifier', starts: [] });
  });
});

describe('arguments', () => {
  it('reads strict modes and keeps the cursor', () => {
    expect(parseNavigationArgs({ path: 'a.ts', line: 3, symbol: 'id', occurrence: 2, cursor: 'c' }))
      .toEqual({ ok: true, args: { path: 'a.ts', line: 3, mode: 'symbol', symbol: 'id', occurrence: 2, cursor: 'c' } });
    expect(parseNavigationArgs({ path: 'a.ts', line: 3, character: 5 }))
      .toEqual({ ok: true, args: { path: 'a.ts', line: 3, mode: 'character', character: 5 } });
    expect(parseNavigationArgs({ path: '', line: 3, character: 5 }).ok).toBe(false);
    expect(parseNavigationArgs({ path: 'a.ts', line: 0, character: 5 }).ok).toBe(false);
  });
});

describe('ordering', () => {
  it('dedupes by file and range and puts unnamed locations last', () => {
    const r = (l: number) => ({ startLine: l, startCharacter: 0, endLine: l, endCharacter: 1 });
    expect(orderNavigationLocations([{ range: r(0) }, { filePath: 'b', range: r(2) }, { filePath: 'a', range: r(5) },
      { filePath: 'b', range: r(1) }, { filePath: 'b', range: r(2) }]))
      .toEqual([{ filePath: 'a', range: r(5) }, { filePath: 'b', range: r(1) }, { filePath: 'b', range: r(2) }, { range: r(0) }]);
  });
});

const doc = (lines: string[]): NavigationDocument => ({ version: 1, isDirty: false, lineCount: lines.length, lineText: (n) => lines[n] });

const outlineNode = (name: string, children?: RawOutlineSymbol[]): RawOutlineSymbol => ({
  name, kind: 'method', range: { startLine: 0, startCharacter: 0, endLine: 1, endCharacter: 0 }, children,
});

function outlineFixture() {
  const document = { ...doc(['test', '']), isDirty: true };
  const children = Array.from({ length: 104 }, (_, index) => outlineNode(`method${index}`));
  const symbols = vi.fn(async () => ({ roots: [outlineNode('Parent', children)] }));
  const openDocument = vi.fn(async () => ({ ...document }));
  const current = vi.fn(async () => true);
  const resolveInput = vi.fn(async () => ({ physicalPath: '/fixture/test.ts', current }));
  const host = { openDocument, locate: async () => undefined, outline: { symbols } };
  let authority = 'initial';
  const service = new CodeNavigationService(host, { resolveInput, authorityRevision: () => authority, generation: () => 1,
    retired: () => false, classifyTarget: async () => ({ kind: 'unsupported' }) });
  return { service, document, resolveInput, current, openDocument, host, symbols, revoke: () => { authority = 'revoked'; } };
}

describe('file outline', () => {
  it('advertises only for a capable host and includes the continuation instruction', () => {
    const { host } = outlineFixture();
    expect(codeNavigationToolSpecsForHost(undefined)).toHaveLength(0);
    expect(codeNavigationToolSpecsForHost({ ...host, outline: undefined }).map(spec => spec.function.name))
      .toEqual(['go_to_definition', 'find_references']);
    expect(codeNavigationToolSpecsForHost(host)).toContain(FILE_OUTLINE_SPEC);
    expect(FILE_OUTLINE_SPEC.function.description.endsWith('To continue, send the same path with cursor set to nextCursor.')).toBe(true);
    expect(FILE_OUTLINE_SPEC.function.parameters).toMatchObject({ required: ['path'] });
  });

  it('keeps page bytes bounded and retains valid descendants of oversized parents', () => {
    const raw = { roots: [
      outlineNode('x'.repeat(8000), [outlineNode('kept')]),
      ...Array.from({ length: 61 }, (_, index) => outlineNode(`${index}` + '名\"'.repeat(98))),
    ] };
    const pages = paginateFileOutline(raw, snapshotOutlineDocument(doc(['test', ''])));
    expect(pages.length).toBeGreaterThan(1);
    expect(pages[0].symbols[0]).toMatchObject({ name: 'kept', startLine: 1, endLine: 1 });
    expect(pages.reduce((total, page) => total + page.returned, 0)).toBe(62);
    for (const page of pages) {
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(7000);
      expect(page).toMatchObject({ status: 'ok', total: 62, unsupported: 1, complete: false });
    }
  });

  it('filters malformed coordinates and terminates a cyclic provider tree', () => {
    const invalid = { ...outlineNode('bad'), range: { startLine: 0, startCharacter: 5, endLine: 0, endCharacter: 7 } };
    const children = [invalid, outlineNode('kept')];
    const root = outlineNode('parent', children);
    children.push(root);
    const [page] = paginateFileOutline({ roots: [root] }, snapshotOutlineDocument(doc(['test', ''])));
    expect(page).toMatchObject({ total: 2, unsupported: 2, complete: false, returned: 2,
      symbols: [{ name: 'parent', children: [{ name: 'kept', startLine: 1, endLine: 1 }] }] });
  });

  it('returns incomplete when no language provider returns symbols', async () => {
    const fixture = outlineFixture();
    fixture.symbols.mockResolvedValueOnce({ roots: [] });
    expect(await fixture.service.runOutline({ path: 'test.ts' })).toMatchObject({
      status: 'not-available', reason: 'no-provider-or-no-locations', complete: false,
      total: 0, unsupported: 0, documentVersion: 1, unsaved: true,
    });
  });

  it('keeps the open version on the first page and expires cursors after edits', async () => {
    const fixture = outlineFixture();
    fixture.symbols.mockImplementationOnce(async () => {
      fixture.document.version++;
      return { roots: [outlineNode('Parent', Array.from({ length: 104 }, (_, index) => outlineNode(`method${index}`)))] };
    });
    const first = await fixture.service.runOutline({ path: 'test.ts' });
    expect(first).toMatchObject({ returned: 100, total: 105, firstOrdinal: 1, documentVersion: 1, unsaved: true, complete: false });
    const next = await fixture.service.runOutline({ path: 'test.ts', cursor: first.nextCursor });
    expect(next).toMatchObject({ status: 'failed', reason: 'cursor-expired', symbols: [] });
    expect(fixture.symbols).toHaveBeenCalledOnce();
  });

  it('consumes a cursor once and links children to the parent on the earlier page', async () => {
    const fixture = outlineFixture();
    const first = await fixture.service.runOutline({ path: 'test.ts' });
    const requests = await Promise.all([
      fixture.service.runOutline({ path: 'test.ts', cursor: first.nextCursor }),
      fixture.service.runOutline({ path: 'test.ts', cursor: first.nextCursor }),
    ]);
    expect(requests.filter(answer => answer.status === 'ok')).toEqual([expect.objectContaining({
      total: 105, returned: 5, firstOrdinal: 101, complete: true,
      parentLinks: Array.from({ length: 5 }, (_, index) => ({ childOrdinal: 101 + index, parentOrdinal: 1 })),
    })]);
    expect(requests.filter(answer => answer.status === 'failed')).toEqual([expect.objectContaining({ reason: 'cursor-expired' })]);
    expect(fixture.symbols).toHaveBeenCalledOnce();
  });

  it('does not ask the language provider before live admission or release results after Stop', async () => {
    const fixture = outlineFixture();
    const abort = new AbortController();
    fixture.current.mockResolvedValueOnce(false);
    const refused = await fixture.service.runOutline({ path: 'test.ts' });
    expect(refused).toMatchObject({ status: 'refused', reason: 'input-no-longer-readable', symbols: [] });
    expect(refused).not.toHaveProperty('documentVersion');
    expect(fixture.openDocument).not.toHaveBeenCalled();
    expect(fixture.symbols).not.toHaveBeenCalled();
    fixture.symbols.mockImplementationOnce(async () => {
      abort.abort();
      return { roots: [outlineNode('private symbol')] };
    });
    const result = await fixture.service.runOutline({ path: 'test.ts' }, abort.signal);
    expect(result).toMatchObject({ status: 'cancelled', reason: 'cancelled', symbols: [], total: 0 });
    expect(result).not.toHaveProperty('documentVersion');
  });

  it('rechecks authority after opening and before asking the provider', async () => {
    const fixture = outlineFixture();
    fixture.openDocument.mockImplementationOnce(async () => {
      fixture.revoke();
      return fixture.document;
    });
    const result = await fixture.service.runOutline({ path: 'test.ts' });
    expect(result).toMatchObject({ status: 'cancelled', reason: 'authority-changed', symbols: [], total: 0 });
    expect(result).not.toHaveProperty('documentVersion');
    expect(fixture.symbols).not.toHaveBeenCalled();
  });
});

describe('smoke N1: an answer that stops at the import of the symbol', () => {
  // [lines, 0-based line of the location, inside an import of another module]
  const cases: Array<[string[], number, boolean]> = [
    [["import { total } from './a';"], 0, true],
    [['import {', '  total,', "} from './a';"], 1, true],
    [["import { total } from './a'", '', 'console.log(total)'], 2, false],
    [["import { total } from './a'", 'total()'], 0, true],
    [["const { total } = require('./a');"], 0, true],
    [["import total = require('./a');"], 0, true],
    [["export { total } from './a';"], 0, true],
    [["import { a } from './a';", 'total();'], 1, false],
    [['export function total() {', '  return 1;', '}'], 0, false],
    [['const total = 1;'], 0, false],
    [['from pkg.a import total'], 0, true],
    [['from a import (', '    total,', ')', 'print(total)'], 1, true],
    [['from a import (', '    total,', ')', 'print(total)'], 3, false],
    [['import os'], 0, true],
    [['import os', 'os.path'], 1, false],
  ];
  it.each(cases)('%j line %i: %s', (lines, line0, expected) => {
    expect(inImportStatement(doc(lines), line0)).toBe(expected);
  });

  const r = (line: number) => ({ startLine: line, startCharacter: 9, endLine: line, endCharacter: 14 });
  it('flags only an answer wholly in the queried file with a location on its import', () => {
    const b = doc(["import { total } from './a';", '', 'export const sum = total(1);']);
    expect(importNotFollowed([{ filePath: 'b', range: r(0), sameDocument: true }, { filePath: 'b', range: r(2), sameDocument: true }], b)).toBe(true);
    // A location in another file: the import was followed.
    expect(importNotFollowed([{ filePath: 'b', range: r(0), sameDocument: true }, { filePath: 'a', range: r(0) }], b)).toBe(false);
    // A local symbol: every location in the file, none on an import.
    expect(importNotFollowed([{ filePath: 'b', range: r(2), sameDocument: true }], b)).toBe(false);
    // A host that cannot say a location is the queried file never flags it.
    expect(importNotFollowed([{ filePath: 'b', range: r(0) }], b)).toBe(false);
    expect(importNotFollowed([], b)).toBe(false);
  });
});
