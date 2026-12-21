import { createHash } from 'node:crypto';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import JSZip from 'jszip';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString } from 'pdf-lib';
import { ZipFile } from 'yazl';
import { expect, it, vi } from 'vitest';
import { DocumentInputIssues, documentPlainText } from '../DocumentContracts';
import { validateDocumentRequest } from '../DocumentValidation';
import { renderDocx } from '../DocxRenderer';
import { admitDocumentLayout } from '../DocumentLayoutAdmission';
import { renderPdf } from '../PdfRenderer';
import { markdownDocumentCard } from '../DocumentWrite';
import { pdfTestFont } from './pdfTestFont';

const image = '![圖](x)';
const repeated = image + ' ' + image;
const at = (line: number, ...columns: number[]) => columns.map(column => ({
  location: 'Line ' + line + ', column ' + column,
}));
const crlf = (...rows: string[]) => rows.join('\r\n');
const request = (markdown: string, format: 'docx' | 'pdf' = 'docx') =>
  validateDocumentRequest({ schema_version: 1, path: 'example.' + format, format, template: 'report-v1',
    document: { language: 'zh-Hant', markdown } }, { finalizeTitle: true });

function issues(markdown: string) {
  try { request(markdown); }
  catch (error) { if (error instanceof DocumentInputIssues) return error; throw error; }
  throw new Error('Expected Markdown diagnostics');
}

it('D3 B1 round-trips PDF URI delimiters through the saved annotation', async () => {
  const parsed = request('[a](<https://x.test/a(b>) [b](https://x.test/p\\)q) [c](https://x.test/c)', 'pdf');
  const block = parsed.document.blocks[0];
  if (block.type !== 'paragraph') throw new Error('Expected a paragraph');
  // The Markdown parser normalizes backslashes. Exercise the writer with a literal backslash too.
  block.content.find(run => run.href === 'https://x.test/c')!.href = 'https://x.test/a\\b';
  const bytes = Uint8Array.from(pdfTestFont()).buffer;
  const rendered = await renderPdf(parsed, async () => [{
    bytes, sha256: createHash('sha256').update(new Uint8Array(bytes)).digest('hex'), family: 'UnodeTest',
  }]);
  const saved = await PDFDocument.load(rendered.bytes, { throwOnInvalidObject: true });
  const annotations = saved.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray);
  const uris = annotations.asArray().map(ref => {
    const action = saved.context.lookup(ref, PDFDict).lookup(PDFName.of('A'), PDFDict);
    return action.lookup(PDFName.of('URI'), PDFHexString, PDFString).decodeText();
  });
  expect(uris).toEqual(['https://x.test/a(b', 'https://x.test/p)q', 'https://x.test/a\\b']);
});

it('D3 B2 renders prices and still reports math', () => {
  const prices = ['The fee is $25 per seat (US$).', 'Budget $1.2M, mostly $-denominated', 'costs $5 and $10', '$2x+1$'];
  for (const price of prices) expect(request(price).document.blocks).toMatchObject([{ content: [{ text: price }] }]);
  for (const math of ['$$x^2$$', '$x^2$', '$$\nx^2\n$$']) {
    expect(issues(math).issues[0]).toMatchObject({ location: 'Line 1, column 1', issue: expect.stringContaining('Math syntax') });
  }
});

it.each([
  'fee (US$)/(CA$) ratio',
  '$AAPL/$TSLA pair',
  'All figures in US$m unless stated; HK$ amounts are converted.',
  'Revenue (US$) rose while costs (HK$) fell.',
  'Prices in A$, NZ$ and S$ apply.',
  'US$-denominated bonds and HK$-denominated deposits',
  'The US$/HK$ rate is fixed.',
  'Use columns $A:$C',
])('D3 I1 preserves literal dollar text %s', source => {
  expect(request(source).document.blocks).toMatchObject([{ content: [{ text: source }] }]);
});

it.each([
  ['We paid $500 for report_final.xlsx and $200 for the rest.'],
  ['Budget $5,000 (see Q4_budget.xlsx), actual $4,800'],
  ['Costs $5 per [file](https://example.com/my_file.pdf) and $6.', 'Costs $5 per file and $6.'],
  ['Fee $5 {approx.} vs $6'],
  ['Dear ${name}, your balance is $5'],
  ['Fee $5 {approx.}; currency symbol: $.'],
  ['Fee $5 {approx.} vs.$6'],
])('D3 F1 closing guards preserve literal dollars in %s', (source, rendered = source) => {
  const [block] = request(source).document.blocks;
  expect(block.type === 'paragraph' && documentPlainText(block.content)).toBe(rendered);
});

it.each(['$x^2$', '$\\alpha$', '$a_1$', '$$x$$', '$$\nx^2\n$$', '$2^3$', '\u0024{x}$', '$x}$'])(
  'D3 I1 diagnoses math %j and gives a literal dollar form', source => {
    expect(issues(source).issues[0]).toMatchObject({
      location: 'Line 1, column 1',
      issue: expect.stringContaining('To show a dollar sign, write \\$.'),
    });
    expect(request(source.replaceAll('$', '\\$')).document.blocks).toHaveLength(1);
  },
);

it('D3 I1 treats inline code as a boundary for all unsupported-syntax scans', () => {
  for (const [source, rendered] of [
    ['\x60$x^2$\x60', '$x^2$'],
    ['Set $X^2 in \x60a$\x60 b', 'Set $X^2 in a$ b'],
    ['Set $X in \x60a$\x60 b', 'Set $X in a$ b'],
    ['Note [^a \x60b]\x60', 'Note [^a b]'],
    ['Use <b title="\x60value\x60">', 'Use <b title="value">'],
    ['Use <!NOTE \x60value>\x60', 'Use <!NOTE value>'],
    ['Show <!-- \x60-->\x60', 'Show <!-- -->'],
  ]) {
    expect.soft(() => {
      const [block] = request(source).document.blocks;
      expect(block.type === 'paragraph' && documentPlainText(block.content), source).toBe(rendered);
    }, source).not.toThrow();
  }
  expect(issues('\x60$x^2$\x60 $x^2$').issues).toMatchObject(at(1, 9));
});

it('D3 B4 reports decoded control characters with the other inline diagnostics', () => {
  const source = crlf('> - Intro', '>   > 中文 &#13; <b> &#xC;');
  expect(issues(source).issues).toMatchObject([
    { ...at(2, 10)[0], issue: expect.stringContaining('This character') },
    { ...at(2, 16)[0], issue: expect.stringContaining('Raw HTML') },
    { ...at(2, 20)[0], issue: expect.stringContaining('This character') },
  ]);
});

it('D3 B5 reports the source where the parser drops over-nested content', () => {
  expect(issues('para\n\n' + '>'.repeat(70) + 'deep text').issues).toMatchObject([
    { location: 'Line 3, column 65', issue: expect.stringContaining('List or quote nesting at this depth') },
  ]);
});

it('D3 B6 bounds work for ordinary unmatched angle and bracket punctuation', () => {
  const source = 'a < b '.repeat(6_666) + '>\n\n' + '['.repeat(40_000);
  const before = performance.now();
  expect(request(source).document.blocks).toHaveLength(2);
  expect(performance.now() - before).toBeLessThan(15_000);
});

it('D3 B8 uses the actionable input copy for empty content and draft mode changes', () => {
  for (const issue of ['Supply Markdown with visible document content.',
    'Keep the same body type for every draft part. Use a new draft name to change body type.']) {
    expect(markdownDocumentCard({ code: 'invalid-input', stage: 'input', targetEffect: 'none', markdown: true,
      issues: [{ location: 'document.markdown', issue }] })).toEqual({ state: 'failed', draftKept: false });
  }
});

it('locates repeated HTML in nested quotes and a list after Chinese text and CRLF', () => {
  expect(issues(crlf('> - Intro', '>   > *中文 <b> <b>*', '')).issues).toMatchObject(at(2, 11, 15));
});
it('locates real images in nested table cells around escaped pipes and inline code', () => {
  const row = '>   | **中文\\|' + image + '** | \x60' + image + '\x60 ' + image + ' |';
  expect(issues(crlf('> - | H | H |', '>   | --- | --- |', row, '')).issues).toMatchObject(at(3, 13, 35));
});
it('retains escaped and fenced look-alikes as text, including a literal tab', () => {
  const blocks = request(crlf('\\' + image, '', '\x60\x60\x60md', '\t' + image, '\x60\x60\x60')).document.blocks;
  expect(blocks).toMatchObject([{ type: 'paragraph' }, { type: 'paragraph' }]);
  expect(blocks.map(block => block.type === 'paragraph' && documentPlainText(block.content))).toEqual([image, 'md\n\t' + image]);
});
it.each([
  ['unordered list, spaces', '- >   ', [7, 15]],
  ['ordered list, spaces', '1. >     ', []],
  ['unordered list, tab', '- >\t  ', [7, 15]],
  ['ordered list, tab', '1. >\t ', []],
  ['three quotes, four spaces', '>>>    ', [8, 16]],
  ['three quotes, five spaces', '>>>     ', []],
  ['three quotes, tab before spaces', '>>>\t   ', []],
  ['three quotes, space before tab', '>>> \t', [6, 14]],
] as const)('uses the pinned parser block classification with %s', (_name, prefix, columns) => {
  const source = crlf('# 中文', '', prefix + repeated, '');
  if (columns.length) {
    expect(issues(source).issues).toMatchObject(at(3, ...columns));
    expect(issues(source).issues).toEqual(issues(source).issues);
  } else {
    const block = request(source).document.blocks.find(value => value.type === 'paragraph' && value.content.some(run => run.code));
    expect(block).toMatchObject({ content: [{ text: (prefix === '>>>\t   ' ? ' ' : '') + repeated, code: true }] });
    expect(request(source)).toEqual(request(source));
  }
});

it('collects bounded problems with task markers, widths, footnotes, destinations and an unclosed fence', () => {
  const failed = issues(crlf('- [x] task', '', '| A | B |', '| --- | --- |', '| One |', '', '[^1]: footnote',
    '', '[relative](here) [active](javascript:alert(1))', '', '\x60\x60\x60ts', 'text'));
  expect(failed.issues.map(issue => issue.location)).toEqual([
    'Line 1, column 3', 'Line 5, column 1', 'Line 7, column 1',
    'Line 9, column 1', 'Line 9, column 18', 'Line 11, column 1',
  ]);
  const many = issues(Array.from({ length: 24 }, () => image).join(' '));
  expect(many.issues).toHaveLength(20);
  expect(many.omittedIssues).toBe(4);
});

const url = 'https://example.invalid/report?q=one&v=two';
const sample = crlf(
  '# 中文 Report', '', 'Setext', '------', '', '###### Small heading', '',
  '***Marked*** with \x60a < b\x60 and [Reference][ref]', 'soft break  ', 'hard break', '',
  '7. First', '   - Nested', '', '     Continued', '8. Last', '',
  '> Quote', '> > - Quoted list', '', '---', '',
  '| Key | Value |', '| :--- | ---: |', '| **中文** | *Right* |', '',
  '\x60\x60\x60ts', '  code <tag>', '\x60\x60\x60', '', '[ref]: ' + url,
);

it('emits native Word numbering, hierarchy, links, breaks, styled cells, code and quote indentation', async () => {
  const parsed = request(sample);
  const zip = await JSZip.loadAsync((await renderDocx(parsed, () => new ZipFile())).bytes);
  const member = (name: string) => zip.file(name)!.async('string');
  const xml = await member('word/document.xml');
  expect(xml).toContain('中文 Report');
  expect(xml).toContain('Heading2');
  expect(xml).toContain('Heading6');
  expect(xml).toContain('<w:b/><w:i/>');
  expect(xml).toContain('<w:br/>');
  expect(xml).toContain('<w:pBdr>');
  expect(xml).toContain('<w:jc w:val="right"/>');
  expect(xml).toContain('Courier New');
  expect(xml).toContain('  code &lt;tag&gt;');
  expect(xml).toContain('w:left="1260"');
  expect(xml).toContain('<w:ilvl w:val="1"/>');
  expect(await member('word/numbering.xml')).toContain('<w:start w:val="7"/>');
  expect(await member('word/_rels/document.xml.rels')).toContain('Target="https://example.invalid/report?q=one&amp;v=two" TargetMode="External"');
});

it('extracts Markdown from the PDF with styled text, a vector rule and a URI annotation without fetching', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network disabled'));
  try {
    const fonts = async (_language: string, style: 'regular' | 'bold') => {
      const bytes = Uint8Array.from(pdfTestFont(style === 'bold', '中文•')).buffer;
      return [{ bytes, sha256: createHash('sha256').update(new Uint8Array(bytes)).digest('hex'), family: 'UnodeTest' }];
    };
    const result = await renderPdf(request(sample, 'pdf'), fonts);
    const reader = await getDocument({ data: Uint8Array.from(result.bytes), useSystemFonts: false }).promise;
    try {
      const page = await reader.getPage(1);
      const { items } = await page.getTextContent();
      const strings = items.flatMap(item => 'str' in item ? [item.str] : []);
      const compact = strings.join('').replace(/\s/g, '');
      for (const value of ['中文Report', 'Setext', 'Smallheading', 'Marked', 'a<b', 'Reference', 'softbreak', 'hardbreak',
        '7.First', 'Nested', 'Continued', '8.Last', 'Quotedlist', 'Key', 'Right', 'ts', 'code<tag>']) {
        expect(compact).toContain(value);
      }
      expect((await page.getAnnotations()).map(annotation => annotation.url)).toContain(url);
      const { fnArray, argsArray } = await page.getOperatorList();
      expect(fnArray.some((op, index) => {
        const bounds = argsArray[index]?.[2];
        return op === OPS.constructPath && bounds && bounds[2] - bounds[0] > 400 && bounds[1] === bounds[3];
      })).toBe(true);
      expect(items.some(item => 'transform' in item && item.transform[2] !== 0)).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
    } finally { await reader.destroy(); }
  } finally { fetch.mockRestore(); }
});

it('keeps the existing language admission for Markdown CJK glyphs', () => {
  const parsed = validateDocumentRequest({ schema_version: 1, path: 'english.pdf', format: 'pdf', template: 'report-v1',
    document: { language: 'en', markdown: 'Hello 中文' } });
  expect(admitDocumentLayout(parsed.document).fields.flatMap(field => field.issues)).toMatchObject([
    { code: 'document-language-required', codePoint: 'U+4E2D' },
  ]);
});
