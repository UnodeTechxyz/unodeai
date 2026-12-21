import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import { writeTaskDocx } from '../../__tests__/support/taskDocumentFixture';
import { extractWorkspaceDocument } from '../ContentAssetStore';

const run = (text: string) => `<w:r><w:t>${text}</w:t></w:r>`;
const paragraph = (text: string) => `<w:p>${run(text)}</w:p>`;
const cell = (body: string) => `<w:tc>${body}</w:tc>`;
const table = (...cells: string[]) => `<w:tbl><w:tr>${cells.map(cell).join('')}</w:tr></w:tbl>`;
const control = (body: string) => `<w:sdt><w:sdtPr/><w:sdtContent>${body}</w:sdtContent></w:sdt>`;
const boxContent = (body: string) => `<w:txbxContent>${body}</w:txbxContent>`;
const alternate = (choice: string, fallback: string) => `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"`
  + ` xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:v="urn:schemas-microsoft-com:vml">`
  + (choice ? `<mc:Choice Requires="wps"><w:drawing><wps:txbx>${choice}</wps:txbx></w:drawing></mc:Choice>` : '')
  + `<mc:Fallback><w:pict><v:textbox>${fallback}</v:textbox></w:pict></mc:Fallback></mc:AlternateContent>`;
const box = (text: string) => `<w:r>${alternate(boxContent(paragraph(text)), boxContent(paragraph(text)))}</w:r>`;
const mc = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const math = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
const w14 = 'http://schemas.microsoft.com/office/word/2010/wordml';
const malformedLimit = 'The main Word XML is malformed. Text at and after the first XML error may be missing.';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'unode-worker-docx-text-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function bodyBytes(body: string) {
  const file = join(root, 'synthetic.docx');
  await writeTaskDocx(file, 'Start', false, body);
  return readFile(file);
}

async function readBody(body: string) {
  return extractWorkspaceDocument(await bodyBytes(body), { taskDocumentView: true });
}

async function expectLegacyParity(body: string) {
  const bytes = await bodyBytes(body);
  const xml = await (await JSZip.loadAsync(bytes)).file('word/document.xml')!.async('string');
  const expected = docxBlocks(xml).join('\n\n');
  expect.soft((await extractWorkspaceDocument(bytes)).text).toBe(expected);
  expect.soft((await extractWorkspaceDocument(bytes, { taskDocumentView: true })).text).toBe(expected);
}

describe('actual bounded Office worker text extraction', () => {
  it('preserves escaped angle brackets rather than treating decoded source text as markup', async () => {
    const result = await readBody(paragraph('A &lt; B &amp; C &gt; D') + paragraph('&lt;script&gt;not executable&lt;/script&gt;'));
    expect(result.text).toBe('Start\n\nA < B & C > D\n\n<script>not executable</script>');
  });

  it('decodes entities exactly once and retains paragraphs, breaks, Unicode and numbering', async () => {
    const result = await readBody(paragraph('&amp;lt; &#x1F600; &#233; &quot;x&quot;')
      + `<w:p>${run('1.01 合同')}<w:r><w:br/></w:r>${run('契約')}</w:p>` + paragraph('계약'));
    expect(result.text).toBe('Start\n\n&lt; 😀 é "x"\n\n1.01 合同\n契約\n\n계약');
  });

  it.each([
    ['emoji fallback', `<w:p>${run('Done ')}<mc:AlternateContent xmlns:mc="${mc}" xmlns:w16se="http://schemas.microsoft.com/office/word/2015/wordml/symex">`
      + `<mc:Choice Requires="w16se"><w16se:symEx w16se:char="2705"/></mc:Choice><mc:Fallback>${run('✅')}</mc:Fallback>`
      + `</mc:AlternateContent>${run(' ok')}</w:p>`, 'Done ✅ ok'],
    ['unknown Choice with Fallback', `<mc:AlternateContent xmlns:mc="${mc}" xmlns:x="urn:unknown">`
      + `<mc:Choice Requires="x">${paragraph('wrong')}</mc:Choice><mc:Fallback>${paragraph('Fallback')}</mc:Fallback></mc:AlternateContent>`, 'Fallback'],
    ['only the second Choice applies', `<mc:AlternateContent xmlns:mc="${mc}" xmlns:x="urn:unknown">`
      + `<mc:Choice Requires="w x">${paragraph('wrong')}</mc:Choice><mc:Choice xmlns:alias="${w14}" Requires="w alias">${paragraph('Second')}</mc:Choice>`
      + `<mc:Fallback>${paragraph('wrong')}</mc:Fallback></mc:AlternateContent>`, 'Second'],
    ['first of two supported Choices applies', `<mc:AlternateContent xmlns:mc="${mc}" xmlns:alias="${w14}">`
      + `<mc:Choice Requires="alias">${paragraph('First')}</mc:Choice><mc:Choice Requires="w">${paragraph('wrong')}</mc:Choice>`
      + `<mc:Fallback>${paragraph('wrong')}</mc:Fallback></mc:AlternateContent>`, 'First'],
    ['WPS box with a different fallback', alternate(boxContent(paragraph('Box')), boxContent(paragraph('wrong'))), 'Box'],
    ['inline equation', `<w:p>${run('Eq: ')}<m:oMath xmlns:m="${math}"><m:r><m:t>x=1</m:t></m:r></m:oMath>${run(' done')}</w:p>`, 'Eq: x=1 done'],
    ['display equation', `<eq:oMathPara xmlns:eq="${math}"><eq:oMath><eq:r><eq:t>y</eq:t></eq:r>`
      + '<eq:r><eq:t>=2</eq:t></eq:r></eq:oMath></eq:oMathPara>' + paragraph('Next'), 'y=2\n\nNext'],
  ])('reads %s in both views', async (_name, body, expected) => {
    const result = await readBody(body);
    expect.soft(result.text).toBe(`Start\n\n${expected}`);
    expect.soft(result.documentText).toBe(`Start\n\n${expected}`);
    expect(result.coverageLimits).toEqual([]);
  });

  it('recovers recognizable text under an undeclared Word prefix without a coverage notice', async () => {
    const zip = new JSZip();
    zip.file('word/document.xml', `<w:document><w:body>${paragraph('Recovered')}</w:body></w:document>`);
    const bytes = await zip.generateAsync({ type: 'nodebuffer' });
    expect(await extractWorkspaceDocument(bytes)).toEqual({ text: 'Recovered' });
    expect(await extractWorkspaceDocument(bytes, { taskDocumentView: true }))
      .toEqual({ text: 'Recovered', documentText: 'Recovered', coverageLimits: [] });
  });

  it('reports possible body text loss for an unsupported Choice without a Fallback', async () => {
    const result = await readBody(`<mc:AlternateContent xmlns:mc="${mc}" xmlns:x="urn:unknown">`
      + `<mc:Choice Requires="x">${paragraph('Unsupported representation')}</mc:Choice></mc:AlternateContent>`);
    const limit = 'Some Word body text may be missing because its format is unsupported.';
    expect(result.text).toBe(`Start\n\n[DOCX notice] ${limit}`);
    expect(result.documentText).toBe('Start');
    expect(result.coverageLimits).toEqual([limit]);
  });

  it.each([
    ['plain paragraphs', paragraph('First') + paragraph('Second')],
    ['table', table(paragraph('Left'), paragraph('Right'))],
    ['tabs', `<w:p>${run('One')}<w:r><w:tab/></w:r>${run('Two')}</w:p>`],
    ['repeated spaces and paragraph edges', paragraph('  One   two  ')],
    ['space-only paragraph', paragraph('   ') + paragraph('Next')],
    ['entities and breaks', `<w:p>${run(' &lt; &amp; &#233; ')}<w:r><w:br/></w:r>${run(' next &quot;x&quot; ')}</w:p>`],
  ])('matches 1.0.2 docxBlocks for %s', async (_name, body) => expectLegacyParity(body));

  it('delivers the exact Word body for the invariant W-prime input table', async () => {
    const cases = [
      { name: 'box in the middle', body: `<w:p>${run('Intro ')}${box('Box')}${run('Tail sentence')}</w:p>` + paragraph('Next'),
        legacy: 'Intro Tail sentence\n\nBox\n\nNext' },
      { name: 'box at the start', body: `<w:p>${box('Box')}${run('Anchoring sentence')}</w:p>`,
        legacy: 'Anchoring sentence\n\nBox' },
      { name: 'box in a cell', body: table(`<w:p>${run('Cell ')}${box('Box')}${run('tail')}</w:p>`, paragraph('Right')),
        legacy: 'Cell tail\n\nBox\n\nRight', numbered: 'Cell tail Box\tRight' },
      { name: 'fallback only', body: `<w:p>${run('Left ')}<w:r>${alternate('', boxContent(paragraph('Fallback')))}</w:r>${run('right')}</w:p>`,
        legacy: 'Left right\n\nFallback' },
      { name: 'nested tables', body: table(paragraph('Left'), paragraph('Before') + table(paragraph('Nested'), paragraph('Value')) + paragraph('After')),
        legacy: 'Left\n\nBefore\n\nNested\n\nValue\n\nAfter', numbered: 'Left\tBefore Nested\tValue After' },
      { name: 'self-closing paragraphs in cells', body: table(paragraph('Left'), '<w:p/>', paragraph('Right'), '<w:p w:rsidR="0123"/>') + paragraph('Next'),
        legacy: 'Left\n\nRight\n\nNext', numbered: 'Left\t\tRight\t\n\nNext' },
      { name: 'content controls', body: control(table(control('<w:p><w:pPr><w:tabs><w:tab w:pos="123"/></w:tabs></w:pPr>'
        + '<alias:r xmlns:alias="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><alias:t>Controlled</alias:t></alias:r></w:p>'),
      paragraph('Right'))) + paragraph('Next'),
        legacy: 'Controlled\n\nRight\n\nNext', numbered: 'Controlled\tRight\n\nNext' },
      { name: 'escaped and literal greater-than attributes', body: '<w:p w:x="a&gt;b"/>'
        + `<w:p w:x="a>b">${run('One')}<w:r><w:tab/></w:r>${run('Two')}</w:p>`, legacy: 'One Two', numbered: 'One\tTwo' },
    ];
    for (const { name, body, legacy, numbered = legacy, coverage = [] } of cases) {
      const result = await readBody(body);
      const notice = coverage.map(limit => `\n\n[DOCX notice] ${limit}`).join('');
      expect.soft(result.text, `${name}, read_file and compatibility snapshot`).toBe(`Start\n\n${legacy}${notice}`);
      expect.soft(result.documentText, `${name}, numbered text`).toBe(`Start\n\n${numbered}`);
      expect.soft(result.coverageLimits, `${name}, coverage`).toEqual(coverage);
    }
    const started = performance.now();
    const malformed = await readBody('<w:tbl><w:tr>' + cell(paragraph('Recovered cell')) + '<w:p>'.repeat(20_000));
    expect.soft(malformed, 'unclosed row and 20k unclosed paragraphs').toEqual({
      text: `Start\n\nRecovered cell\n\n[DOCX notice] ${malformedLimit}`,
      documentText: 'Start\n\nRecovered cell',
      coverageLimits: [malformedLimit],
      bodyCoverageLimits: [malformedLimit],
    });
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it('preserves the multiset of accepted Word text tokens across generated documents', async () => {
    let seed = 103;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    for (let document = 0; document < 12; document++) {
      const expected = ['Start'];
      const token = () => {
        const value = `Token${next() % 23}`;
        expected.push(value);
        return value;
      };
      const blocks = Array.from({ length: 8 }, (_, index) => {
        const first = token();
        const inside = token();
        const last = token();
        const body = `<w:p>${run(first + ' ')}${box(inside)}${run(last)}</w:p>`;
        switch ((next() + index) % 4) {
          case 0: return body;
          case 1: return control(body);
          case 2: return table('<w:p/>', body, paragraph(token()));
          default: return table(control(table(body, paragraph(token()))), paragraph(token()));
        }
      });
      const result = await readBody(blocks.join(''));
      for (const text of [result.text, result.documentText]) {
        expect.soft(text?.match(/\S+/g)?.sort(), `generated document ${document}`).toEqual(expected.slice().sort());
      }
      // Keep the same generated structure and tokens, with ordinary inline runs for parity.
      const ordinary = blocks.join('').replace(/<w:r><mc:AlternateContent[^>]*>[\s\S]*?<w:t>(Token\d+)<\/w:t>[\s\S]*?<\/mc:AlternateContent><\/w:r>/g,
        (_alternate, token) => run(`  ${token}  `));
      await expectLegacyParity(ordinary);
    }
  });
});

// Verbatim 1.0.2 OfficeWorker.ts oracle and its two helpers (7036b561c).
function docxBlocks(xml: string): string[] {
  const paragraphs = [...xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/gi)].map((match) => xmlText(match[1]));
  const blocks = paragraphs.filter(Boolean);
  return blocks.length > 0 ? blocks : [xmlText(xml)].filter(Boolean);
}

function xmlText(xml: string): string {
  // Strip markup before decoding entities: literal "< B & C >" in a document is text, not a tag.
  return decodeXml(xml
    .replace(/<w:tab\b[^>]*\/?>(?:<\/w:tab>)?/gi, '\t')
    .replace(/<w:(?:br|cr)\b[^>]*\/?>(?:<\/w:(?:br|cr)>)?/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}

function decodeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_whole, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_whole, decimal) => String.fromCodePoint(parseInt(decimal, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}
